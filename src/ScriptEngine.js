// ScriptEngine.js - the command library behind the Studio "Block Script" language.
//
// Rule syntax (one per line, see World.parseScript):
//   OnTouch:<block> command? args... [once] [cooldown=3] [chance=50]
//   OnTouchEnd:<block> command? args...
//   OnStart command? args...                 (once, when a round begins)
//   OnTimer:<seconds> command? args...       (every N seconds, synced across players)
//   OnKey:<letter> command? args...          (when the player presses that key)
//   OnDeath command? args...                 (when the local player dies)
//   OnTickUpdate:command? args...            (continuous animation every frame/tick)
//
// A block name can be exact ("door1"), a prefix wildcard ("lava*") or "all".
// Commands are split in three groups:
//   PLAYER_COMMANDS - affect the player that triggered the rule (heal?, speed?, ...)
//   WORLD_COMMANDS  - change blocks (hide?, color?, move?, ...). When fired by a player action
//                     they are broadcast so every client sees the same change.
//   TICK_COMMANDS   - deterministic animations computed from the shared clock (spin?, bob?, ...)
import * as THREE from 'three';

// ---------------------------------------------------------------- helpers

export function findBlocks(world, name) {
    if (!name) return [];
    const items = world.items || [];
    if (name === 'all' || name === '*') return items.filter(o => o.isMesh);
    if (name.endsWith('*')) {
        const prefix = name.slice(0, -1);
        return items.filter(o => o.name && o.name.startsWith(prefix));
    }
    return items.filter(o => o.name === name);
}

const num = (v, d = 0) => { const n = parseFloat(v); return Number.isNaN(n) ? d : n; };
const bool = (v, d = true) => (v === undefined ? d : !/^(false|off|no|0)$/i.test(String(v)));

function setCollide(world, part, on) {
    part.userData.collide = !!on;
    const i = world.collidables.indexOf(part);
    if (on && i === -1) world.collidables.push(part);
    else if (!on && i !== -1) world.collidables.splice(i, 1);
}

function setOpacity(part, opacity) {
    const mats = Array.isArray(part.material) ? part.material : [part.material];
    mats.forEach(m => { if (!m) return; m.transparent = opacity < 1; m.opacity = opacity; m.needsUpdate = true; });
}

function setColor(world, part, hex) {
    const mats = Array.isArray(part.material) ? part.material : [part.material];
    mats.forEach(m => { if (m && m.color) m.color.setHex(hex); });
    if (part.userData && part.userData.serial) part.userData.serial.color = hex;
}

// Hooks main.js installs so the engine can reach things that live in main.js's scope.
export const hooks = {
    explode: null,     // (THREE.Vector3, radius, force, damage)
    sfx: null,         // (name, volume)
    message: null,     // (text) -> system chat line
    giveKey: null,     // (keyId)
    removeKey: null,   // (keyId)
    giveWeapon: null,  // (type) equip rocketlauncher|sword|nokia|buildtool
    removeWeapon: null, // () unequip
    banner: null,      // (text, seconds) big on-screen text
    setSky: null,      // (hexColor)
    openUrl: null,
    setBrightness: null, // (0..1) day/night light level
    startTag: null,    // (seconds) begin the ebelemece (tag) game loop
    stopTag: null,     // () end it and restore everyone
    brightnessGet: null, // () -> current 0..1 light level
    shakeCamera: null,  // (amount, seconds)
    broadcast: null,   // (command, args) -> sends a 'script_cmd' to other players
};

// Pulls the generic modifiers (once / cooldown=N / chance=N) out of an args list.
export function extractModifiers(args) {
    const mods = { once: false, cooldown: 0, chance: 100 };
    const rest = [];
    (args || []).forEach(a => {
        const s = String(a);
        if (/^once$/i.test(s)) mods.once = true;
        else if (/^cooldown=/i.test(s)) mods.cooldown = num(s.split('=')[1], 0);
        else if (/^chance=/i.test(s)) mods.chance = num(s.split('=')[1], 100);
        else rest.push(a);
    });
    return { args: rest, mods };
}

// ---------------------------------------------------------------- WORLD commands
// signature: (world, args, ctx) where ctx = { player, target, remote }

export const WORLD_COMMANDS = {
    // ---- visibility / existence
    hide(world, [name]) { findBlocks(world, name).forEach(b => { b.visible = false; setCollide(world, b, false); }); },
    show(world, [name]) { findBlocks(world, name).forEach(b => { b.visible = true; setCollide(world, b, true); }); },
    toggle(world, [name]) {
        findBlocks(world, name).forEach(b => {
            const on = !b.visible; b.visible = on; setCollide(world, b, on);
        });
    },
    delete(world, [name]) { findBlocks(world, name).forEach(b => world.removePart(b)); },
    remove(world, args, ctx) { WORLD_COMMANDS.delete(world, args, ctx); },
    destroy(world, args, ctx) { WORLD_COMMANDS.delete(world, args, ctx); },
    clone(world, [name, dx, dy, dz]) {
        findBlocks(world, name).forEach(b => {
            const s = b.userData.serial || {};
            const c = world.createBlock(
                b.position.x + num(dx, 0), b.position.y + num(dy, 3), b.position.z + num(dz, 0),
                s.w || 1, s.h || 1, s.d || 1, s.color ?? 0xffffff, ['static']);
            c.name = b.name + '_clone';
            c.scale.copy(b.scale); c.rotation.copy(b.rotation);
        });
    },

    // ---- appearance
    color(world, [name, col]) { const hex = world.constructor.parseColorArg(col); findBlocks(world, name).forEach(b => setColor(world, b, hex)); },
    paint(world, args, ctx) { WORLD_COMMANDS.color(world, args, ctx); },
    randomcolor(world, [name]) { findBlocks(world, name).forEach(b => setColor(world, b, Math.floor(Math.random() * 0xffffff))); },
    transparency(world, [name, v]) { const t = Math.min(1, Math.max(0, num(v, 0.5))); findBlocks(world, name).forEach(b => setOpacity(b, 1 - t)); },
    opacity(world, [name, v]) { const o = Math.min(1, Math.max(0, num(v, 1))); findBlocks(world, name).forEach(b => setOpacity(b, o)); },
    glow(world, [name, v]) {
        findBlocks(world, name).forEach(b => {
            const mats = Array.isArray(b.material) ? b.material : [b.material];
            mats.forEach(m => { if (m && m.emissive) { m.emissive.copy(m.color); m.emissiveIntensity = num(v, 1); } });
        });
    },
    unglow(world, [name]) {
        findBlocks(world, name).forEach(b => {
            const mats = Array.isArray(b.material) ? b.material : [b.material];
            mats.forEach(m => { if (m && m.emissive) m.emissiveIntensity = 0; });
        });
    },
    rename(world, [name, newName]) { findBlocks(world, name).forEach(b => { b.name = newName; }); },

    // ---- transform
    move(world, [name, x, y, z]) { findBlocks(world, name).forEach(b => b.position.add(new THREE.Vector3(num(x), num(y), num(z)))); },
    moveto(world, [name, x, y, z]) { findBlocks(world, name).forEach(b => b.position.set(num(x), num(y), num(z))); },
    goto(world, [name, dest]) {
        const d = findBlocks(world, dest)[0];
        if (d) findBlocks(world, name).forEach(b => b.position.copy(d.position));
    },
    rotate(world, [name, x, y, z]) {
        const r = Math.PI / 180;
        findBlocks(world, name).forEach(b => { b.rotation.x += num(x) * r; b.rotation.y += num(y) * r; b.rotation.z += num(z) * r; });
    },
    setrotation(world, [name, x, y, z]) {
        const r = Math.PI / 180;
        findBlocks(world, name).forEach(b => b.rotation.set(num(x) * r, num(y) * r, num(z) * r));
    },
    size(world, [name, x, y, z]) {
        findBlocks(world, name).forEach(b => b.scale.set(num(x, 1), num(y, num(x, 1)), num(z, num(x, 1))));
    },
    grow(world, [name, f]) { findBlocks(world, name).forEach(b => b.scale.multiplyScalar(num(f, 1.2))); },
    shrink(world, [name, f]) { findBlocks(world, name).forEach(b => b.scale.multiplyScalar(1 / Math.max(0.01, num(f, 1.2)))); },
    scatter(world, [name, r]) {
        const range = num(r, 5);
        findBlocks(world, name).forEach(b => { b.position.x += (Math.random() - 0.5) * range * 2; b.position.z += (Math.random() - 0.5) * range * 2; });
    },

    // ---- physics flags
    collide(world, [name, on]) { findBlocks(world, name).forEach(b => setCollide(world, b, bool(on))); },
    cancollide(world, args, ctx) { WORLD_COMMANDS.collide(world, args, ctx); },
    anchor(world, [name, on]) {
        const anchored = bool(on);
        findBlocks(world, name).forEach(b => {
            b.userData.anchored = anchored;
            const i = world.dynamicObjects.indexOf(b);
            if (!anchored) { b.userData.velocityY = 0; if (i === -1) world.dynamicObjects.push(b); }
            else if (i !== -1) world.dynamicObjects.splice(i, 1);
        });
    },
    unanchor(world, [name]) { WORLD_COMMANDS.anchor(world, [name, 'false']); },
    drop(world, [name]) { WORLD_COMMANDS.anchor(world, [name, 'false']); },
    bounce(world, [name, force]) {
        findBlocks(world, name).forEach(b => {
            if (world.dynamicObjects.indexOf(b) === -1) { b.userData.anchored = false; world.dynamicObjects.push(b); }
            b.userData.velocityY = num(force, 30);
        });
    },
    shove(world, [name, x, y, z]) {
        findBlocks(world, name).forEach(b => {
            if (world.dynamicObjects.indexOf(b) === -1) { b.userData.anchored = false; world.dynamicObjects.push(b); }
            b.userData.velocityX = (b.userData.velocityX || 0) + num(x);
            b.userData.velocityY = (b.userData.velocityY || 0) + num(y);
            b.userData.velocityZ = (b.userData.velocityZ || 0) + num(z);
        });
    },

    // ---- spawning / effects
    spawn(world, [name, x, y, z, col, sx, sy, sz]) {
        const hex = col ? world.constructor.parseColorArg(col) : 0xffffff;
        const b = world.createBlock(num(x), num(y, 5), num(z), num(sx, 1), num(sy, num(sx, 1)), num(sz, num(sx, 1)), hex, ['static']);
        if (name) b.name = name;
    },
    spawnrain(world, [name, count, x, z, radius, col]) {
        const n = Math.min(40, Math.max(1, parseInt(count, 10) || 5));
        const hex = col ? world.constructor.parseColorArg(col) : 0xff8800;
        for (let i = 0; i < n; i++) {
            const b = world.createBlock(num(x) + (Math.random() - 0.5) * num(radius, 20), 40 + Math.random() * 15, num(z) + (Math.random() - 0.5) * num(radius, 20), 1.5, 1.5, 1.5, hex, ['static']);
            if (name) b.name = name;
            b.userData.anchored = false; b.userData.velocityY = 0;
            world.dynamicObjects.push(b);
        }
    },
    explode(world, [name, radius, force, damage], ctx) {
        const targets = name ? findBlocks(world, name) : (ctx && ctx.target ? [ctx.target] : []);
        targets.forEach(b => {
            const c = new THREE.Box3().setFromObject(b).getCenter(new THREE.Vector3());
            if (hooks.explode) hooks.explode(c, num(radius, 14), num(force, 55), num(damage, 0));
        });
    },
    explodeat(world, [x, y, z, radius, force, damage]) {
        if (hooks.explode) hooks.explode(new THREE.Vector3(num(x), num(y), num(z)), num(radius, 14), num(force, 55), num(damage, 0));
    },
    sound(world, [name, vol]) { if (hooks.sfx) hooks.sfx(name || 'rocketExplode', vol !== undefined ? num(vol, 0.6) : undefined); },
    playsound(world, args) { WORLD_COMMANDS.sound(world, args); },

    // ---- environment
    sky(world, [col]) { if (hooks.setSky) hooks.setSky(world.constructor.parseColorArg(col)); },
    fog(world, [col, density]) {
        const scene = world.scene;
        if (!scene) return;
        scene.fog = new THREE.FogExp2(world.constructor.parseColorArg(col || 'gray'), num(density, 0.01));
    },
    // brightness? 0.15  -> 0 = pitch black night, 1 = full daylight (lights + skybox)
    brightness(world, [v]) { if (hooks.setBrightness) hooks.setBrightness(Math.min(1, Math.max(0, num(v, 0.5)))); },
    darkness(world, [v]) { if (hooks.setBrightness) hooks.setBrightness(1 - Math.min(1, Math.max(0, num(v, 0.8)))); },
    // night? [brightness] [fogColor] [fogDensity] - one-shot dark, foggy atmosphere
    night(world, [b, col, dens]) {
        if (hooks.setBrightness) hooks.setBrightness(Math.min(1, Math.max(0, num(b, 0.12))));
        if (world.scene) world.scene.fog = new THREE.FogExp2(world.constructor.parseColorArg(col || 'black'), num(dens, 0.03));
    },
    day(world) { if (hooks.setBrightness) hooks.setBrightness(0.75); if (world.scene) world.scene.fog = null; },
    nofog(world) { if (world.scene) world.scene.fog = null; },


    // ---- doors & gates (script-driven; the Key/Door toolbar items work separately)
    // opendoor? block [seconds] - block turns non-solid for N seconds (default 3), then closes.
    opendoor(world, [name, secs]) {
        findBlocks(world, name).forEach(b => {
            if (b.userData._scriptOpen) return;
            b.userData._scriptOpen = true;
            const was = b.userData.collide !== false;
            setCollide(world, b, false);
            setOpacity(b, 0.25);
            setTimeout(() => { setCollide(world, b, was); setOpacity(b, 1); b.userData._scriptOpen = false; }, num(secs, 3) * 1000);
        });
    },
    lockdoor(world, [name]) { findBlocks(world, name).forEach(b => { setCollide(world, b, true); setOpacity(b, 1); }); },
    unlockdoor(world, [name]) { findBlocks(world, name).forEach(b => { setCollide(world, b, false); setOpacity(b, 0.25); }); },

    // ---- timing / show-off
    // countdown? 5 "GO!" - big on-screen 5..4..3..2..1 then the final text
    countdown(world, [n, finalText]) {
        const total = Math.min(60, Math.max(1, parseInt(n, 10) || 5));
        for (let i = 0; i <= total; i++) {
            setTimeout(() => {
                if (!hooks.banner) return;
                const left = total - i;
                hooks.banner(left > 0 ? String(left) : (finalText || 'GO!'), left > 0 ? 1 : 2);
            }, i * 1000);
        }
    },
    // lightning? - quick white flash of the whole map
    lightning(world) {
        if (!hooks.setBrightness || !hooks.brightnessGet) return;
        const base = hooks.brightnessGet();
        [0, 120, 200, 330].forEach((t, i) => setTimeout(() => hooks.setBrightness(i % 2 === 0 ? 1 : base), t));
        setTimeout(() => hooks.setBrightness(base), 450);
        if (hooks.sfx) hooks.sfx('rocketExplode', 0.25);
    },
    // meteor? x z [radius] - a glowing rock falls from the sky and explodes where it lands
    meteor(world, [x, z, radius]) {
        const b = world.createBlock(num(x), 90, num(z), 3, 3, 3, 0xff5a00, ['static']);
        b.name = '_meteor';
        const mats = Array.isArray(b.material) ? b.material : [b.material];
        mats.forEach(m => { if (m.emissive) { m.emissive.setHex(0xff3300); m.emissiveIntensity = 1.2; } });
        setCollide(world, b, false);
        let y = 90;
        const iv = setInterval(() => {
            y -= 2.2; b.position.y = y; b.rotation.x += 0.2; b.rotation.z += 0.15;
            if (y <= 2) {
                clearInterval(iv);
                if (hooks.explode) hooks.explode(new THREE.Vector3(num(x), 2, num(z)), num(radius, 14), 70, 40);
                world.removePart(b);
            }
        }, 30);
    },
    // earthquake? [seconds] [strength] - every block wobbles, camera shakes
    earthquake(world, [secs, strength]) {
        const dur = num(secs, 3) * 1000, amt = num(strength, 0.25);
        const parts = (world.items || []).filter(o => o.isMesh && o.visible).slice(0, 300);
        const base = parts.map(p => p.position.clone());
        const t0 = performance.now();
        if (hooks.shakeCamera) hooks.shakeCamera(amt * 4, dur / 1000);
        const iv = setInterval(() => {
            const el = performance.now() - t0;
            if (el > dur) { parts.forEach((p, i) => p.position.copy(base[i])); clearInterval(iv); return; }
            parts.forEach((p, i) => { p.position.x = base[i].x + (Math.random() - 0.5) * amt; p.position.z = base[i].z + (Math.random() - 0.5) * amt; });
        }, 40);
    },
    // swap? blockA blockB - exchange positions
    swap(world, [a, b]) {
        const A = findBlocks(world, a)[0], B = findBlocks(world, b)[0];
        if (!A || !B) return;
        const t = A.position.clone(); A.position.copy(B.position); B.position.copy(t);
    },
    // lookat? block targetBlock - turn a block to face another
    lookat(world, [a, b]) {
        const B = findBlocks(world, b)[0];
        if (!B) return;
        findBlocks(world, a).forEach(A => { A.rotation.y = Math.atan2(B.position.x - A.position.x, B.position.z - A.position.z); });
    },
    // settime? day|night|dusk|dawn
    settime(world, [t]) {
        const k = String(t || 'day').toLowerCase();
        const table = { day: [0.75, null], dawn: [0.45, 'orange'], dusk: [0.3, 'purple'], night: [0.1, 'black'] };
        const [b, fog] = table[k] || table.day;
        if (hooks.setBrightness) hooks.setBrightness(b);
        if (world.scene) world.scene.fog = fog ? new THREE.FogExp2(world.constructor.parseColorArg(fog), 0.012) : null;
    },
    // colorall? red - paint every block
    colorall(world, [col]) { const h = world.constructor.parseColorArg(col); (world.items || []).filter(o => o.isMesh).forEach(b => setColor(world, b, h)); },
    // hideall? / showall? - affect every block that has the given name prefix ("all" = everything)
    hideall(world, [prefix]) { WORLD_COMMANDS.hide(world, [(prefix || 'all')]); },
    showall(world, [prefix]) { WORLD_COMMANDS.show(world, [(prefix || 'all')]); },
    // trail? block [colour] - drops a small fading cube at the block's position
    trail(world, [name, col]) {
        const hex = world.constructor.parseColorArg(col || 'white');
        findBlocks(world, name).forEach(b => {
            const t = world.createBlock(b.position.x, b.position.y, b.position.z, 0.5, 0.5, 0.5, hex, ['static']);
            setCollide(world, t, false);
            let o = 1; const iv = setInterval(() => { o -= 0.1; setOpacity(t, Math.max(0, o)); if (o <= 0) { clearInterval(iv); world.removePart(t); } }, 80);
        });
    },

    // ---- messages (everyone sees)
    message(world, args) { if (hooks.message) hooks.message(args.join(' ')); },
    announce(world, args) { if (hooks.banner) hooks.banner(args[0] || '', num(args[1], 3)); },
    banner(world, args) { if (hooks.banner) hooks.banner(args[0] || '', num(args[1], 3)); },
};

// Commands that only make sense for the local player (never broadcast).
// signature: (player, args, ctx)
export const PLAYER_COMMANDS = {
    kill(p) { p.fallApart(); },
    heal(p, [n]) { p.health = Math.min(p.maxHealth, p.health + num(n, 25)); },
    fullheal(p) { p.health = p.maxHealth; },
    damage(p, [n]) { p.takeDamage(num(n, 10)); },
    hurt(p, args) { PLAYER_COMMANDS.damage(p, args); },
    sethealth(p, [n]) { p.health = Math.min(p.maxHealth, Math.max(1, num(n, 100))); },
    maxhealth(p, [n]) { p.maxHealth = Math.max(1, num(n, 100)); p.health = Math.min(p.health, p.maxHealth); },
    shield(p, [secs]) {
        p.invulnerableUntil = Date.now() + num(secs, 5) * 1000;
        const orig = p.takeDamage.bind(p);
        if (!p._origTakeDamage) {
            p._origTakeDamage = orig;
            p.takeDamage = (a) => (Date.now() < (p.invulnerableUntil || 0) ? false : p._origTakeDamage(a));
        }
        p.chat('Shield on!');
    },

    // ---- movement
    speed(p, [v, secs]) {
        const base = p._baseSpeed ?? (p._baseSpeed = p.speed);
        p.speed = num(v, base);
        if (secs !== undefined) { clearTimeout(p._speedTimer); p._speedTimer = setTimeout(() => { p.speed = base; }, num(secs) * 1000); }
    },
    jump(p, [v, secs]) {
        const base = p._baseJump ?? (p._baseJump = p.jumpForce);
        p.jumpForce = num(v, base);
        if (secs !== undefined) { clearTimeout(p._jumpTimer); p._jumpTimer = setTimeout(() => { p.jumpForce = base; }, num(secs) * 1000); }
    },
    gravity(p, [v, secs]) {
        const base = p._baseGravity ?? (p._baseGravity = p.gravity);
        p.gravity = num(v, base);
        if (secs !== undefined) { clearTimeout(p._gravTimer); p._gravTimer = setTimeout(() => { p.gravity = base; }, num(secs) * 1000); }
    },
    resetstats(p) {
        if (p._baseSpeed !== undefined) p.speed = p._baseSpeed;
        if (p._baseJump !== undefined) p.jumpForce = p._baseJump;
        if (p._baseGravity !== undefined) p.gravity = p._baseGravity;
    },
    launch(p, [f]) { p.velocity.y = num(f, 60); p.onGround = false; },
    push(p, [x, y, z]) { p.velocity.x += num(x); p.velocity.y += num(y); p.velocity.z += num(z); p.onGround = false; },
    fling(p, [f]) {
        const a = Math.random() * Math.PI * 2, s = num(f, 60);
        p.velocity.set(Math.cos(a) * s, s * 0.6, Math.sin(a) * s); p.onGround = false;
    },
    freeze(p, [secs]) {
        const base = p._baseSpeed ?? (p._baseSpeed = p.speed);
        const baseJ = p._baseJump ?? (p._baseJump = p.jumpForce);
        p.speed = 0; p.jumpForce = 0;
        clearTimeout(p._freezeTimer);
        p._freezeTimer = setTimeout(() => { p.speed = base; p.jumpForce = baseJ; }, num(secs, 3) * 1000);
        p.chat('Frozen!');
    },
    // ragdoll? [seconds] [launchForce] - body goes limp and tumbles (other players see it too)
    ragdoll(p, [secs, force]) {
        if (force !== undefined) { const f = num(force, 0); p.velocity.y = f; p.velocity.x += (Math.random() - 0.5) * f * 0.5; p.velocity.z += (Math.random() - 0.5) * f * 0.5; }
        p.startRagdoll(num(secs, 4));
    },
    stumble(p, [s]) { if (p.triggerStumble) p.triggerStumble(num(s, 1)); },

    // ---- teleport
    tpxyz(p, [x, y, z]) { p.teleport(new THREE.Vector3(num(x), num(y), num(z))); },
    tprandom(p, [r]) {
        const range = num(r, 30);
        p.teleport(new THREE.Vector3((Math.random() - 0.5) * range * 2, 30, (Math.random() - 0.5) * range * 2));
    },
    tpup(p, [h]) { p.teleport(p.mesh.position.clone().add(new THREE.Vector3(0, num(h, 30), 0))); },
    tpforward(p, [d]) {
        const dir = new THREE.Vector3(Math.sin(p.mesh.rotation.y), 0, Math.cos(p.mesh.rotation.y));
        p.teleport(p.mesh.position.clone().addScaledVector(dir, num(d, 20)));
    },
    // tpswap? <blockA> <blockB> - teleports to whichever of the two blocks is farther away
    tpswap(p, [a, b], ctx) {
        const A = findBlocks(ctx.world, a)[0], B = findBlocks(ctx.world, b)[0];
        if (!A || !B) return;
        const far = p.mesh.position.distanceTo(A.position) < p.mesh.position.distanceTo(B.position) ? B : A;
        const top = new THREE.Box3().setFromObject(far).max.y;
        p.teleport(new THREE.Vector3(far.position.x, top + 1.2, far.position.z));
    },
    respawn(p) { p.fallApart(); },
    spawnpoint(p, [x, y, z], ctx) {
        const pos = x !== undefined ? new THREE.Vector3(num(x), num(y, 5), num(z)) : p.mesh.position.clone();
        ctx.world.customSpawn = pos;
        p.chat('Checkpoint saved!');
    },

    // ---- chat / feedback
    say(p, args) { p.chat(args.join(' ')); },
    chat(p, args) { p.chat(args.join(' ')); },
    dance(p) { p.startDance(); },
    wave(p) { p.startWave(); },
    stopdance(p) { p.stopDance(); },
    shake(p, [s]) { p.triggerStumble(num(s, 1.5)); },


    // ---- ebelemece (tag game) -------------------------------------------------------------
    // ebelemece? [roundSeconds]  - starts the game: every round (default 20s) a different player
    // is "ebe": they get a sword and grow bigger while the round goes on. Everyone agrees on who
    // it is because the pick comes from the shared clock + the sorted player list.
    ebelemece(p, [secs]) { if (hooks.startTag) hooks.startTag(num(secs, 20)); },
    ebe(p, [secs]) { if (hooks.startTag) hooks.startTag(num(secs, 20)); },
    ebestop() { if (hooks.stopTag) hooks.stopTag(); },

    // ---- extra player effects
    // knockback? block [force] - launches the player away from a block (default: the touched one)
    knockback(p, [name, force], ctx) {
        const src = (name && findBlocks(ctx.world, name)[0]) || ctx.target;
        const f = num(force, 40);
        const dir = src ? new THREE.Vector3().subVectors(p.mesh.position, src.position) : new THREE.Vector3((Math.random() - 0.5), 0, (Math.random() - 0.5));
        dir.y = 0; if (dir.lengthSq() < 1e-4) dir.set(1, 0, 0);
        dir.normalize();
        p.velocity.x = dir.x * f; p.velocity.z = dir.z * f; p.velocity.y = f * 0.5; p.onGround = false;
    },
    // pull? block [force] - sucks the player toward a block
    pull(p, [name, force], ctx) {
        const src = (name && findBlocks(ctx.world, name)[0]) || ctx.target;
        if (!src) return;
        const dir = new THREE.Vector3().subVectors(src.position, p.mesh.position).normalize().multiplyScalar(num(force, 35));
        p.velocity.x = dir.x; p.velocity.z = dir.z; p.velocity.y = Math.max(p.velocity.y, 8); p.onGround = false;
    },
    // poison? 5 4 - 5 damage per second for 4 seconds
    poison(p, [dmg, secs]) {
        const per = num(dmg, 5), n = Math.min(60, Math.round(num(secs, 4)));
        for (let i = 1; i <= n; i++) setTimeout(() => { if (!p.isDead) p.takeDamage(per); }, i * 1000);
        p.chat('Poisoned!');
    },
    // regen? 5 6 - heals 5 per second for 6 seconds
    regen(p, [amt, secs]) {
        const per = num(amt, 5), n = Math.min(60, Math.round(num(secs, 5)));
        for (let i = 1; i <= n; i++) setTimeout(() => { if (!p.isDead) p.health = Math.min(p.maxHealth, p.health + per); }, i * 1000);
        p.chat('Regenerating...');
    },
    // superjump? 90 10 - high jumps for N seconds ; lowgravity? 10 - floaty for N seconds
    superjump(p, [v, secs]) { PLAYER_COMMANDS.jump(p, [v || 90, secs || 10]); },
    lowgravity(p, [secs]) { PLAYER_COMMANDS.gravity(p, [-30, secs || 10]); },
    slowmo(p, [secs]) { PLAYER_COMMANDS.speed(p, [6, secs || 5]); },
    sprint(p, [secs]) { PLAYER_COMMANDS.speed(p, [38, secs || 8]); },
    // invisible? 5 / visible? - hide your own avatar (other players see the same via presence)
    invisible(p, [secs]) {
        p.mesh.visible = false; p._invisible = true;
        if (secs !== undefined) setTimeout(() => { p.mesh.visible = true; p._invisible = false; }, num(secs, 5) * 1000);
    },
    visible(p) { p.mesh.visible = true; p._invisible = false; },
    // bigplayer? 2 / tiny? 0.5 / normalsize? - scale the avatar (visual only)
    bigplayer(p, [s]) { p.mesh.scale.setScalar(num(s, 2)); },
    tiny(p, [s]) { p.mesh.scale.setScalar(num(s, 0.5)); },
    normalsize(p) { p.mesh.scale.setScalar(1); },
    bighead(p, [s]) { if (p.head) p.head.scale.setScalar(num(s, 2.2)); },
    normalhead(p) { if (p.head) p.head.scale.setScalar(1); },
    // spinme? - makes your avatar do a quick 360
    spinme(p, [secs]) {
        const dur = num(secs, 1) * 1000, t0 = performance.now(), y0 = p.mesh.rotation.y;
        const iv = setInterval(() => {
            const k = (performance.now() - t0) / dur;
            if (k >= 1) { clearInterval(iv); return; }
            p.mesh.rotation.y = y0 + k * Math.PI * 2;
        }, 16);
    },
    // sit? / lie? aren't available; emote with wave?/dance?. givehealthpack? is just heal.
    // score? <n> - adds to a simple personal score shown in chat (keeps a running total)
    score(p, [n]) {
        window.__nbloxScore = (window.__nbloxScore || 0) + num(n, 1);
        p.chat(`Score: ${window.__nbloxScore}`);
    },
    resetscore() { window.__nbloxScore = 0; },
    // ifscore? 10 command args... - runs the command once your score is at least N
    ifscore(p, [n, cmd, ...rest], ctx) { if ((window.__nbloxScore || 0) >= num(n, 1)) runCommand(cmd, rest, ctx); },
    // ifnear? block distance command args... - run only if the player is close to a block
    ifnear(p, [name, dist, cmd, ...rest], ctx) {
        const b = findBlocks(ctx.world, name)[0];
        if (b && p.mesh.position.distanceTo(b.position) <= num(dist, 8)) runCommand(cmd, rest, ctx);
    },

    // ---- tools & keys
    givetool(p, args) {
        const name = args.find(a => a.toLowerCase() !== 'player') || 'Tool';
        if (!p.tools) p.tools = [];
        if (!p.tools.includes(name)) p.tools.push(name);
        p.chat(`Received: ${name}`);
    },
    removetool(p, [name]) { if (p.tools) p.tools = p.tools.filter(t => t !== name); },
    // giveweapon? rocketlauncher|sword|nokia|buildtool  - equips it instantly
    giveweapon(p, [type]) { if (hooks.giveWeapon) hooks.giveWeapon((type || 'rocketlauncher').toLowerCase()); },
    removeweapon() { if (hooks.removeWeapon) hooks.removeWeapon(); },
    givekey(p, [id]) { if (hooks.giveKey) hooks.giveKey(id); p.chat(`Got key: ${id}`); },
    removekey(p, [id]) { if (hooks.removeKey) hooks.removeKey(id); },
    // haskey? <id> <command> <args...> - only runs the nested command if the player owns the key
    haskey(p, [id, cmd, ...rest], ctx) {
        if (!window.__nbloxHeldKeys || !window.__nbloxHeldKeys.has(id)) { p.chat(`You need the "${id}" key.`); return; }
        runCommand(cmd, rest, ctx);
    },
    // iftool? <tool> <command> <args...>
    iftool(p, [tool, cmd, ...rest], ctx) {
        if (!p.tools || !p.tools.includes(tool)) { p.chat(`You need the ${tool}.`); return; }
        runCommand(cmd, rest, ctx);
    },
    // ifhealth? <below|above> <n> <command> <args...>
    ifhealth(p, [mode, n, cmd, ...rest], ctx) {
        const ok = /^below$/i.test(mode) ? p.health < num(n) : p.health > num(n);
        if (ok) runCommand(cmd, rest, ctx);
    },
    // random? <command> <args...> - 50% chance wrapper (use chance=N modifier for other odds)
    random(p, [cmd, ...rest], ctx) { if (Math.random() < 0.5) runCommand(cmd, rest, ctx); },
    // delay? <seconds> <command> <args...>
    delay(p, [secs, cmd, ...rest], ctx) { setTimeout(() => runCommand(cmd, rest, ctx), num(secs, 1) * 1000); },
    // repeat? <times> <interval> <command> <args...>
    repeat(p, [times, interval, cmd, ...rest], ctx) {
        const n = Math.min(100, parseInt(times, 10) || 1);
        for (let i = 0; i < n; i++) setTimeout(() => runCommand(cmd, rest, ctx), i * num(interval, 1) * 1000);
    },
    // chain: several commands in one rule separated by "&&" are handled in the runner.
    open(p, [url]) { if (hooks.openUrl) hooks.openUrl(url); },
};

// Commands whose effect is purely a message/visual for everyone are in WORLD_COMMANDS and get
// broadcast; the names below are the ones the multiplayer layer should NOT re-broadcast because
// they're already deterministic on every client.
export const NO_BROADCAST = new Set(['message', 'announce', 'banner', 'sound', 'playsound']);

// ---------------------------------------------------------------- generic dispatch

// Runs a single command name against ctx = { world, player, target, remote, broadcast }.
// Returns true if the command was recognised.
export function runCommand(name, args, ctx) {
    const cmd = String(name || '').toLowerCase().replace(/\?$/, '');
    if (!cmd) return false;
    // "a && b" chaining is resolved by splitRule(); here we just dispatch.
    if (PLAYER_COMMANDS[cmd] && ctx.player) {
        PLAYER_COMMANDS[cmd](ctx.player, cleanArgs(args), ctx);
        return true;
    }
    if (WORLD_COMMANDS[cmd]) {
        WORLD_COMMANDS[cmd](ctx.world, cleanArgs(args), ctx);
        if (ctx.broadcast && !ctx.remote && hooks.broadcast) hooks.broadcast(cmd, cleanArgs(args));
        return true;
    }
    return false;
}

function cleanArgs(args) { return (args || []).filter(a => String(a).toLowerCase() !== 'player'); }

// Runs a full parsed rule (applies once/cooldown/chance modifiers and "&&" chains).
export function runRule(rule, ctx, ruleState) {
    const { args, mods } = extractModifiers(rule.args);
    const now = Date.now();
    if (mods.once && ruleState.fired) return false;
    if (mods.cooldown && now - (ruleState.lastFire || 0) < mods.cooldown * 1000) return false;
    if (mods.chance < 100 && Math.random() * 100 >= mods.chance) return false;
    ruleState.fired = true; ruleState.lastFire = now;

    // support chaining: "heal? 20 && say? Nice!" -> split args on "&&"
    const groups = [[]];
    args.forEach(a => { if (a === '&&') groups.push([]); else groups[groups.length - 1].push(a); });
    let handled = runCommand(rule.command, groups[0], ctx);
    for (let i = 1; i < groups.length; i++) {
        const [c, ...rest] = groups[i];
        if (c) handled = runCommand(c, rest, ctx) || handled;
    }
    if (!handled) console.warn(`Unknown script command "${rule.command}?" in rule: ${rule.raw}`);
    return handled;
}

// ---------------------------------------------------------------- TICK commands (animations)
// signature: (world, rule, t, tickCount) - t is the shared clock in seconds.
// Everything here is a pure function of the shared clock, so every client agrees.

function base(target, key, value) { if (target.userData[key] === undefined) target.userData[key] = value; return target.userData[key]; }

export const TICK_COMMANDS = {
    // spin? <block> [degreesPerSec] [axis x|y|z]
    spin(world, rule, t) {
        const [name, dps, axis] = rule.args;
        findBlocks(world, name).forEach(b => {
            const a = (axis || 'y').toLowerCase();
            const o = base(b, '_spinBase', { x: b.rotation.x, y: b.rotation.y, z: b.rotation.z });
            b.rotation[a] = o[a] + THREE.MathUtils.degToRad(num(dps, 90)) * t;
        });
    },
    // bob? <block> [amplitude] [period]  - smooth up/down
    bob(world, rule, t) {
        const [name, amp, period] = rule.args;
        findBlocks(world, name).forEach(b => {
            const y0 = base(b, '_bobY', b.position.y);
            b.position.y = y0 + Math.sin((t / num(period, 2)) * Math.PI * 2) * num(amp, 2);
        });
    },
    // slide? <block> <x|y|z> [distance] [period] - back and forth along an axis
    slide(world, rule, t) {
        const [name, axis, dist, period] = rule.args;
        findBlocks(world, name).forEach(b => {
            const a = (axis || 'x').toLowerCase();
            const o = base(b, '_slideBase', { x: b.position.x, y: b.position.y, z: b.position.z });
            b.position[a] = o[a] + Math.sin((t / num(period, 4)) * Math.PI * 2) * num(dist, 8);
        });
    },
    // orbit? <block> <centerBlock> [radius] [period]
    orbit(world, rule, t) {
        const [name, center, radius, period] = rule.args;
        const c = findBlocks(world, center)[0];
        if (!c) return;
        findBlocks(world, name).forEach(b => {
            const ang = (t / num(period, 6)) * Math.PI * 2;
            b.position.x = c.position.x + Math.cos(ang) * num(radius, 10);
            b.position.z = c.position.z + Math.sin(ang) * num(radius, 10);
        });
    },
    // patrol? <block> <x> <z> [period] - ping-pong between its start and an offset
    patrol(world, rule, t) {
        const [name, dx, dz, period] = rule.args;
        findBlocks(world, name).forEach(b => {
            const o = base(b, '_patrolBase', { x: b.position.x, z: b.position.z });
            const k = (Math.sin((t / num(period, 6)) * Math.PI * 2) + 1) / 2;
            b.position.x = o.x + num(dx) * k; b.position.z = o.z + num(dz) * k;
        });
    },
    // pulse? <block> [amount] [period] - gently grows and shrinks
    pulse(world, rule, t) {
        const [name, amt, period] = rule.args;
        findBlocks(world, name).forEach(b => {
            const s0 = base(b, '_pulseScale', b.scale.clone());
            const k = 1 + Math.sin((t / num(period, 1.5)) * Math.PI * 2) * num(amt, 0.2);
            b.scale.copy(s0).multiplyScalar(k);
        });
    },
    // blink? <block> [period] - appears/disappears (also toggles collision)
    blink(world, rule, t) {
        const [name, period] = rule.args;
        const on = Math.floor(t / num(period, 1.4)) % 2 === 0;
        findBlocks(world, name).forEach(b => { b.visible = on; setCollide(world, b, on); });
    },
    // flicker? <block> - rapid unsynchronised-looking but deterministic opacity noise
    flicker(world, rule, t) {
        const [name] = rule.args;
        findBlocks(world, name).forEach(b => setOpacity(b, 0.4 + 0.6 * Math.abs(Math.sin(t * 17) * Math.sin(t * 5.3))));
    },
    // rainbow? <block> [period] - cycles hue
    rainbow(world, rule, t) {
        const [name, period] = rule.args;
        const col = new THREE.Color().setHSL((t / num(period, 4)) % 1, 0.9, 0.55);
        findBlocks(world, name).forEach(b => setColor(world, b, col.getHex()));
    },
    // fade? <block> [period] - smooth opacity pulse
    fade(world, rule, t) {
        const [name, period] = rule.args;
        findBlocks(world, name).forEach(b => setOpacity(b, 0.5 + 0.5 * Math.sin((t / num(period, 3)) * Math.PI * 2)));
    },
    // fall? <block> <maxSteps> [stepSize] - opposite of rise?, sinks then resets
    fall(world, rule, t, tick) {
        const [name, max, step] = rule.args;
        const m = Math.max(1, parseInt(max, 10) || 1);
        findBlocks(world, name).forEach(b => {
            const y0 = base(b, '_fallBaseY', b.position.y);
            b.position.y = y0 - (tick % (m + 1)) * (step !== undefined ? num(step, 1) : 1);
        });
    },
    // shake? <block> [amount] - jitters the block
    shake(world, rule, t) {
        const [name, amt] = rule.args;
        findBlocks(world, name).forEach(b => {
            const o = base(b, '_shakeBase', { x: b.position.x, z: b.position.z });
            b.position.x = o.x + Math.sin(t * 40) * num(amt, 0.15);
            b.position.z = o.z + Math.cos(t * 37) * num(amt, 0.15);
        });
    },
    // wobble? <block> [degrees] [period] - rocks side to side
    wobble(world, rule, t) {
        const [name, deg, period] = rule.args;
        findBlocks(world, name).forEach(b => {
            const o = base(b, '_wobbleBase', b.rotation.z);
            b.rotation.z = o + Math.sin((t / num(period, 2)) * Math.PI * 2) * THREE.MathUtils.degToRad(num(deg, 15));
        });
    },

    // elevator? <block> <height> [period] - rises, pauses, falls, pauses (smooth lift)
    elevator(world, rule, t) {
        const [name, h, period] = rule.args;
        findBlocks(world, name).forEach(b => {
            const y0 = base(b, '_elevBase', b.position.y);
            const p = num(period, 8), ph = (t % p) / p;
            let k = ph < 0.4 ? ph / 0.4 : ph < 0.5 ? 1 : ph < 0.9 ? 1 - (ph - 0.5) / 0.4 : 0;
            k = k * k * (3 - 2 * k);
            b.position.y = y0 + k * num(h, 10);
        });
    },
    // swing? <block> [degrees] [period] - pendulum around its top edge
    swing(world, rule, t) {
        const [name, deg, period] = rule.args;
        findBlocks(world, name).forEach(b => {
            const top = base(b, '_swingTop', { y: b.position.y + (b.userData.serial?.h || 1) * b.scale.y / 2, x: b.position.x, z: b.position.z });
            const len = (b.userData.serial?.h || 1) * b.scale.y / 2;
            const a = Math.sin((t / num(period, 3)) * Math.PI * 2) * THREE.MathUtils.degToRad(num(deg, 35));
            b.rotation.z = a;
            b.position.x = top.x + Math.sin(a) * len;
            b.position.y = top.y - Math.cos(a) * len;
        });
    },
    // colorflash? <block> <colorA> <colorB> [period] - alternates between two colors
    colorflash(world, rule, t) {
        const [name, a, b2, period] = rule.args;
        const on = Math.floor(t / num(period, 0.5)) % 2 === 0;
        const hex = world.constructor.parseColorArg(on ? a : b2);
        findBlocks(world, name).forEach(b => setColor(world, b, hex));
    },
    // sine? <block> <x|y|z> <amplitude> <period> - generic smooth oscillation on any axis
    sine(world, rule, t) {
        const [name, axis, amp, period] = rule.args;
        findBlocks(world, name).forEach(b => {
            const a = (axis || 'y').toLowerCase();
            const o = base(b, '_sineBase', { x: b.position.x, y: b.position.y, z: b.position.z });
            b[ 'position' ][a] = o[a] + Math.sin((t / num(period, 3)) * Math.PI * 2) * num(amp, 2);
        });
    },
    // conveyor? <block> <dx> <dz> - pushes the local player standing on top of it
    conveyor(world, rule) {
        const [name, dx, dz] = rule.args;
        const p = window.__nbloxPlayer;
        if (!p || p.isDead || !p.onGround) return;
        findBlocks(world, name).forEach(b => {
            const box = new THREE.Box3().setFromObject(b);
            const f = p.mesh.position;
            if (f.x >= box.min.x && f.x <= box.max.x && f.z >= box.min.z && f.z <= box.max.z && Math.abs(f.y - box.max.y) < 0.6) {
                p.velocity.x += num(dx, 1) * 0.6; p.velocity.z += num(dz, 0) * 0.6;
            }
        });
    },
    // sway? <block> [degrees] [period] - like wobble but around the Y axis (a signpost in the wind)
    sway(world, rule, t) {
        const [name, deg, period] = rule.args;
        findBlocks(world, name).forEach(b => {
            const o = base(b, '_swayBase', b.rotation.y);
            b.rotation.y = o + Math.sin((t / num(period, 4)) * Math.PI * 2) * THREE.MathUtils.degToRad(num(deg, 20));
        });
    },
    // door? <block> <x|y|z> <distance> [period] - opens and closes on a cycle (a trap door / gate)
    door(world, rule, t) {
        const [name, axis, dist, period] = rule.args;
        findBlocks(world, name).forEach(b => {
            const a = (axis || 'y').toLowerCase();
            const o = base(b, '_doorBase', { x: b.position.x, y: b.position.y, z: b.position.z });
            const open = Math.floor(t / num(period, 3)) % 2 === 1;
            b.position[a] = o[a] + (open ? num(dist, 5) : 0);
            setCollide(world, b, !open);
        });
    },
};

// Single-line documentation for the editor's help panel ("Run / Check" lists unknown commands).
export function allCommandNames() {
    return {
        player: Object.keys(PLAYER_COMMANDS),
        world: Object.keys(WORLD_COMMANDS),
        tick: Object.keys(TICK_COMMANDS),
    };
}
