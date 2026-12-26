/*
  REFACTOR NOTICE:
  World.js has grown large; map-loading, skybox, serialization, animated entities and vehicle
  management will be split into smaller modules (e.g. src/world/skybox.js, src/world/maps.js,
  src/world/animation.js). Tombstone comments below mark code areas intended for extraction.

  Tombstone examples:
    // removed: function legacyLoadMap() {}
    // removed: const heavyAnimatedDefinitions = {}
*/
import * as THREE from 'three';
import { TICK_COMMANDS, runRule, runCommand } from './ScriptEngine.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { boxUnwrapUVs, surfaceManager, materialTextures, terrainTextures } from './utils.js';
import { Vehicle } from './Vehicle.js';

// Per-named-material physical tweaks layered on top of the base color+texture, so e.g.
// water actually looks/feels wet (translucent, low roughness) instead of just being a
// blue-tinted matte cube, and metal has some shine. Anything not listed here just uses
// the plain default (opaque, roughness 0.9, matches the old wood/grass/fabric behavior).
const MATERIAL_PROPS = {
    water: { transparent: true, opacity: 0.75, roughness: 0.15, metalness: 0.05 },
    metal: { roughness: 0.35, metalness: 0.6 },
    slate: { roughness: 0.95, metalness: 0 }
};

// --- Terrain: sculptable-style grass/basalt landscape (Roblox Terrain-inspired) ----------
// Deterministic seeded noise (mulberry32 PRNG + a small hashed value-noise function) so a
// terrain patch only needs to save {size, segments, seed, heightScale, roughness} - a few
// bytes - and can regenerate the EXACT same heightmap on every device, rather than saving
// a full per-vertex height array (which would be huge for any decently-sized terrain and
// blow out the Publish URL for the exact same reason large 3D models used to).
function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function hashLattice(ix, iz, seed) {
    let h = (ix * 374761393 + iz * 668265263 + seed * 2147483647) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h = h ^ (h >>> 16);
    return ((h >>> 0) % 100000) / 100000;
}

// Smooth 2D value noise: bilinear-interpolates hashed lattice-point values with a
// smoothstep ease, so neighboring points blend naturally instead of a blocky/random look.
function valueNoise2D(x, z, seed) {
    const x0 = Math.floor(x), z0 = Math.floor(z);
    const sx = x - x0, sz = z - z0;
    const smooth = (t) => t * t * (3 - 2 * t);
    const n00 = hashLattice(x0, z0, seed), n10 = hashLattice(x0 + 1, z0, seed);
    const n01 = hashLattice(x0, z0 + 1, seed), n11 = hashLattice(x0 + 1, z0 + 1, seed);
    const ix0 = n00 + (n10 - n00) * smooth(sx);
    const ix1 = n01 + (n11 - n01) * smooth(sx);
    return ix0 + (ix1 - ix0) * smooth(sz);
}

// 4-octave fractal noise for natural-looking rolling hills + occasional steeper faces
// (which is what triggers the basalt/rock blend in buildTerrainMaterial below).
function fractalNoise2D(x, z, seed, roughness) {
    let total = 0, amp = 1, maxAmp = 0, freq = 0.045 * roughness;
    for (let o = 0; o < 4; o++) {
        total += valueNoise2D(x * freq, z * freq, seed + o * 101) * amp;
        maxAmp += amp;
        amp *= 0.5;
        freq *= 2.15;
    }
    return total / maxAmp; // ~0..1
}

// Builds the grass/basalt slope-blended terrain material. Uses MeshStandardMaterial +
// onBeforeCompile (rather than a fully custom ShaderMaterial) specifically so the terrain
// keeps reacting correctly to this game's real lights AND shadows (ambient/sun/part
// PointLights) - a bare custom shader wouldn't pick any of that up automatically.
// Blends by OBJECT-space normal.y (steepness), which is exactly the technique Roblox's own
// terrain material blends grass-on-flat vs. rock-on-cliffs by. A per-vertex `paintBlend`
// attribute (-1 = "no override, use the automatic slope blend") lets the Paint brush (see
// main.js's terrain sculpt tool) force specific spots to grass or rock regardless of slope,
// on top of the automatic blending.
function buildTerrainMaterial() {
    const mat = new THREE.MeshStandardMaterial({
        map: terrainTextures.grass,
        roughness: 0.95,
        metalness: 0,
    });
    mat.onBeforeCompile = (shader) => {
        shader.uniforms.basaltMap = { value: terrainTextures.basalt };
        shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nattribute float paintBlend;\nvarying vec3 vObjNormal;\nvarying float vPaintBlend;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvObjNormal = normal;\nvPaintBlend = paintBlend;');
        shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nuniform sampler2D basaltMap;\nvarying vec3 vObjNormal;\nvarying float vPaintBlend;')
            .replace('#include <map_fragment>', `
                {
                    vec4 grassSample = texture2D( map, vMapUv );
                    vec4 rockSample = texture2D( basaltMap, vMapUv );
                    float steepness = 1.0 - clamp( vObjNormal.y, 0.0, 1.0 );
                    float slopeBlend = smoothstep( 0.28, 0.62, steepness );
                    float rockBlend = vPaintBlend >= 0.0 ? vPaintBlend : slopeBlend;
                    vec4 blended = mix( grassSample, rockSample, rockBlend );
                    diffuseColor *= blended;
                }
            `);
    };
    return mat;
}

// Builds the material(s) for a block/part given a color and an optional named material
// ("wood" | "grass" | "fabric" | "water" | "metal" | "slate"). Falls back to the classic
// Plastic studs/inlet look when materialKey is missing/"plastic"/unrecognized. Shared by
// createBlock/createPart here and by main.js's Properties-panel material switcher
// (applyPartMaterial), so both places stay in sync automatically.
export function buildPartMaterials(materialKey, color, isBlock) {
    const col = new THREE.Color(color);
    const tex = materialKey && materialKey !== 'plastic' ? materialTextures[materialKey] : null;

    if (tex) {
        const extra = MATERIAL_PROPS[materialKey] || {};
        const mat = new THREE.MeshStandardMaterial({ map: tex, color: col, roughness: 0.9, ...extra });
        return isBlock ? [mat, mat, mat, mat, mat, mat] : mat;
    }

    if (isBlock) {
        const studMat = new THREE.MeshStandardMaterial({ map: surfaceManager.textures.studs, color: col });
        const inletMat = new THREE.MeshStandardMaterial({ map: surfaceManager.textures.inlet, color: col });
        const sideMat = new THREE.MeshStandardMaterial({ color: col });
        return [sideMat, sideMat, studMat, inletMat, sideMat, sideMat];
    }
    return new THREE.MeshStandardMaterial({ map: surfaceManager.textures.studs, color: col, roughness: 0.5 });
}

export class World {
    constructor(scene) {
        this.scene = scene;
        this.mapGroup = new THREE.Group();
        this.scene.add(this.mapGroup);
        
        this.items = [];
        this.killBricks = [];
        this.collidables = [];
        this.launchPads = [];
        this.teleporters = [];
        // Block-touch scripts: raw text the Studio Script editor saves (persisted with the
        // map itself, see serialize()/loadFromData() 'meta_script'), plus the parsed rules
        // derived from it. See parseScript() below for the tiny language this supports.
        this.script = '';
        this.scriptRules = [];
        this._tickState = {};
        // RigBots flagged to attack the player live here so Player.js can hit-test them
        // the same way it already hit-tests killBricks.
        this.attackingRigs = [];
        // Named countdown clocks from `create: clock(...)` script rules - see
        // updateClocks() below. Keyed by clock name.
        this.clocks = {};
        // Player-placed blocks from the in-game Build tool (main.js) - session-only (not
        // saved into the map itself), but synced across everyone currently playing so
        // "one player builds it, everyone sees it" - see main.js's build_place/build_damage
        // networking.
        this.builtBlocks = [];
        // Same idea as pendingRigs but for imported 3D models (GLB/GLTF) - main.js
        // owns the GLTFLoader, so World just queues the raw saved data on load.
        this.pendingModels = [];
        // Objects with Anchored=false live here so main.js's physics loop can apply
        // gravity/falling to them every frame, same as RigBots.
        this.dynamicObjects = [];
        // { mesh, parentRigId } pairs for parts that were welded (Anchored=true + attached)
        // to a RigBot on save - the rig mesh doesn't exist yet at this point in loading,
        // so main.js reparents these once RigBots have been spawned.
        this.pendingWelds = [];
        
        this.vehicles = [];
        this.animated = [];

        this.bgm = null;

        // Lighting: how bright day/night is for this map (0 = near-pitch-black night, 1 =
        // full bright day). Saved with the map (meta_lighting, see serialize()/
        // loadFromData()) and applied in main.js's applyWorldLighting() - both while
        // editing in Studio AND during actual Play/Test, so what the map author sets
        // actually carries over to the published game instead of being Studio-only.
        this.lighting = { brightness: 0.75 };

        // Default camera mode for this map ('third' | 'first') - see the Camera tool next
        // to Script in the Studio toolbar. Players can still toggle it themselves in-game
        // with the V key; this just sets what they start with.
        this.cameraMode = 'third';

        this.skyboxMesh = null;
        this.setupSkybox();
        this.loadMap('platform');
    }

    setupSkybox() {
        const loader = new THREE.TextureLoader();

        // Use the provided sky image for all faces to create a unified skybox.
        const sharedPath = './1eprhbtmvoo51.png';

        const loadSide = (path) => {
            const tex = loader.load(path);
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.minFilter = THREE.LinearFilter;
            tex.magFilter = THREE.LinearFilter;
            return new THREE.MeshBasicMaterial({ map: tex, side: THREE.BackSide, depthWrite: false });
        };

        // Create materials for every face using the same image.
        const matTop = loadSide(sharedPath);
        const matBottom = loadSide(sharedPath);
        // Rotate bottom so it doesn't appear upside-down.
        if (matBottom.map) {
            matBottom.map.center.set(0.5, 0.5);
            matBottom.map.rotation = Math.PI;
        }

        const materials = [
            loadSide(sharedPath), // px
            loadSide(sharedPath), // nx
            matTop,               // py (up)
            matBottom,            // ny (down)
            loadSide(sharedPath), // pz
            loadSide(sharedPath)  // nz
        ];

        const geo = new THREE.BoxGeometry(400, 400, 400);
        this.skyboxMesh = new THREE.Mesh(geo, materials);
        this.skyboxMesh.renderOrder = -Infinity;
        this.scene.add(this.skyboxMesh);
    }

    // Darkens the skybox to match the Day/Night brightness (see main.js's
    // applyWorldLighting()). The skybox uses MeshBasicMaterial (unlit, by design - so it
    // doesn't need a light source to be visible at all) which means normal scene lighting
    // (ambient/sun) has ZERO effect on it - dimming those alone left the sky image just as
    // bright at "night" as at "day", which is why full darkness never actually looked dark.
    // Tinting each face's own .color toward black (it multiplies with the texture) fixes
    // that without needing any transparency/blend-order handling.
    setSkyboxDarkness(brightness) {
        if (!this.skyboxMesh) return;
        const b = Math.max(0, Math.min(1, brightness ?? 0.75));
        // Small floor (not all the way to 0) so the sky doesn't flash to a jarring pure-black
        // rectangle - just reads as a believably dark night sky.
        const shade = 0.04 + b * 0.96;
        const mats = Array.isArray(this.skyboxMesh.material) ? this.skyboxMesh.material : [this.skyboxMesh.material];
        mats.forEach(m => { if (m && m.color) m.color.setScalar(shade); });
    }

    clear() {
        this.items.forEach(mesh => {
            this.mapGroup.remove(mesh);
            if (mesh.geometry) mesh.geometry.dispose();
        });
        
        this.bgm = null;
        // Reset to defaults on clear (a freshly loaded/new map should start at the normal
        // brightness/camera mode unless its own meta_lighting/meta_camera entries say
        // otherwise - loadFromData() overwrites these again right after this if present).
        this.lighting = { brightness: 0.75 };
        this.cameraMode = 'third';
        // RigBots can't be reconstructed here (they need the player-mesh factory from
        // main.js), so loadFromData() queues raw rig data here for main.js to spawn.
        this.pendingRigs = [];
        this.attackingRigs = [];
        this.clocks = {};
        this.builtBlocks = [];
        this.pendingModels = [];
        this.dynamicObjects = [];
        this.pendingWelds = [];

        // Clear Vehicles
        this.vehicles.forEach(v => {
            this.scene.remove(v.mesh);
            // v.dispose();
        });
        this.vehicles = [];
        this.animated = [];

        this.items = [];
        this.collidables = [];
        this.killBricks = [];
        this.launchPads = [];
        this.teleporters = [];
        this.script = '';
        this.scriptRules = [];
        this._tickState = {};
        this.finishPads = [];
        this.finishPads = [];
    }

    loadMap(name) {
        this.clear();
        switch(name) {
            case 'baseplate': this.setupBaseplate(); break;
            case 'platform': this.setupPlatform(); break;
            case 'easy-obby': this.setupObby(); break;
            case 'digital-circus': this.setupCircus(); break;
            case 'minecraft':
                // Custom Minecraft-like world: lime green baseplate + simple trees
                this.setupMinecraft();
                this.bgm = './minecraftmusic.mp3';
                break;
            case 'geometry-dash':
                // Load the Geometry Dash style 2D obstacle course (spikes marked as 'kill' in setupGeometryDash)
                this.setupGeometryDash();
                // Optionally choose a short, punchy music track for Geometry Dash feel
                this.bgm = './minecraftmusic.mp3';
                break;
            default: console.warn("Unknown map: " + name); this.setupPlatform(); break;
        }
    }

    // New: JSON Serialization for User Worlds
    // ------------------------------------------------------------------
    // Block-touch scripting ("OnTouch:<blockName> command? args...")
    //
    // Small, line-based language for the Studio Script editor. Each line
    // is one rule:
    //   OnTouch:<BlockName> command? arg1 arg2 ...
    // - "OnTouch:<BlockName>" says WHEN this rule fires: whenever a player
    //   touches the part/block named <BlockName> (set via the Properties
    //   panel's Name field).
    // - "command?" (the "?" marks it as an action/command) says WHAT
    //   happens. Built-in commands:
    //     kill? player                 - kills the touching player
    //     giveTool? <toolName> player  - gives the player a named tool
    //     tpTo? <blockName> player     - teleports the player to that block
    //     place? "<partName>" player   - spawns a copy of a named part on
    //                                    top of the touched block
    //   A trailing "player" argument is just a readability marker (only
    //   players can trigger these right now) and is ignored by commands.
    // Unknown/malformed lines are skipped (not an error) so partial/typo'd
    // scripts still run the rules that DID parse correctly.
    // ------------------------------------------------------------------
    parseScript(text) {
        const rules = [];
        if (!text) return rules;
        const lines = String(text).split(/\r?\n/);
        for (const raw of lines) {
            const line = raw.trim();
            if (!line || line.startsWith('--') || line.startsWith('//') || line.startsWith('#')) continue;

            const parseArgs = (rest) => {
                const args = [];
                const argRe = /"([^"]*)"|(\S+)/g;
                let am;
                while ((am = argRe.exec(rest)) !== null) {
                    args.push(am[1] !== undefined ? am[1] : am[2]);
                }
                return args;
            };

            // --- Extra event types -------------------------------------------------------
            // OnTouchEnd:<block> command? ...  - when the player STOPS touching the block
            const touchEndMatch = line.match(/^OnTouchEnd:(\S+)\s+(\w+)\?\s*(.*)$/i);
            if (touchEndMatch) {
                const [, blockName, commandRaw, rest] = touchEndMatch;
                rules.push({ event: 'touchend', blockName, command: commandRaw.toLowerCase(), args: parseArgs(rest), raw: line });
                continue;
            }
            // OnStart command? ...  - once when a round/test begins
            const startMatch = line.match(/^OnStart\s+(\w+)\?\s*(.*)$/i);
            if (startMatch) {
                rules.push({ event: 'start', command: startMatch[1].toLowerCase(), args: parseArgs(startMatch[2]), raw: line });
                continue;
            }
            // OnTimer:<seconds> command? ...  - every N seconds (synced clock)
            const timerMatch = line.match(/^OnTimer:(\d+(?:\.\d+)?)\s+(\w+)\?\s*(.*)$/i);
            if (timerMatch) {
                rules.push({ event: 'timer', seconds: parseFloat(timerMatch[1]), command: timerMatch[2].toLowerCase(), args: parseArgs(timerMatch[3]), raw: line });
                continue;
            }
            // OnKey:<letter> command? ...  - when the player presses that key
            const keyMatch = line.match(/^OnKey:(\S+)\s+(\w+)\?\s*(.*)$/i);
            if (keyMatch) {
                rules.push({ event: 'key', key: keyMatch[1].toLowerCase(), command: keyMatch[2].toLowerCase(), args: parseArgs(keyMatch[3]), raw: line });
                continue;
            }
            // OnJump command? ...  - every time the player jumps
            const jumpMatch = line.match(/^OnJump\s+(\w+)\?\s*(.*)$/i);
            if (jumpMatch) {
                rules.push({ event: 'jump', command: jumpMatch[1].toLowerCase(), args: parseArgs(jumpMatch[2]), raw: line });
                continue;
            }
            // OnLowHealth:30 command? ...  - once each time health drops below 30
            const lowMatch = line.match(/^OnLowHealth:(\d+)\s+(\w+)\?\s*(.*)$/i);
            if (lowMatch) {
                rules.push({ event: 'lowhealth', threshold: parseInt(lowMatch[1], 10), command: lowMatch[2].toLowerCase(), args: parseArgs(lowMatch[3]), raw: line });
                continue;
            }
            // OnChat:word command? ...  - when the local player types a chat message containing "word"
            const chatMatch = line.match(/^OnChat:(\S+)\s+(\w+)\?\s*(.*)$/i);
            if (chatMatch) {
                rules.push({ event: 'chat', word: chatMatch[1].toLowerCase(), command: chatMatch[2].toLowerCase(), args: parseArgs(chatMatch[3]), raw: line });
                continue;
            }
            // OnDeath command? ...  - whenever the local player dies
            const deathMatch = line.match(/^OnDeath\s+(\w+)\?\s*(.*)$/i);
            if (deathMatch) {
                rules.push({ event: 'death', command: deathMatch[1].toLowerCase(), args: parseArgs(deathMatch[2]), raw: line });
                continue;
            }

            // OnTouch:<blockName> command? args... - fires when a player touches <blockName>.
            const touchMatch = line.match(/^OnTouch:(\S+)\s+(\w+)\?\s*(.*)$/i);
            if (touchMatch) {
                const [, blockName, commandRaw, rest] = touchMatch;
                rules.push({ event: 'touch', blockName, command: commandRaw.toLowerCase(), args: parseArgs(rest), raw: line });
                continue;
            }

            // OnTickUpdate:command? args... - fires repeatedly on a fixed timer (not tied to
            // any particular block, so no block name between the colon and the command).
            const tickMatch = line.match(/^OnTickUpdate:(\w+)\?\s*(.*)$/i);
            if (tickMatch) {
                const [, commandRaw, rest] = tickMatch;
                rules.push({ event: 'tick', command: commandRaw.toLowerCase(), args: parseArgs(rest), raw: line });
                continue;
            }

            // ifpart:touch <blockName> command? args... - fires whenever any unanchored part
            // (Anchored=false - a physically moving block, not the player) touches the named
            // block. Unlike OnTouch (players only), this is for block-vs-block contact, e.g.
            // "ifpart:touch zemin delete?" to despawn a falling/rolling part when it hits the
            // ground.
            const partTouchMatch = line.match(/^ifpart:touch\s+(\S+)\s+(\w+)\??\s*(.*)$/i);
            if (partTouchMatch) {
                const [, blockName, commandRaw, rest] = partTouchMatch;
                rules.push({ event: 'parttouch', blockName, command: commandRaw.toLowerCase(), args: parseArgs(rest), raw: line });
                continue;
            }

            // create: clock(<seconds>) "<name>" tick=true shwscr=true
            // Defines a named countdown clock. tick=true means it's cyclic - it counts down
            // from <seconds>, and the instant it hits 0 it immediately starts over again
            // (synced across every player automatically - see World.updateClocks() for why).
            // shwscr=true shows it as a countdown in the top-of-screen HUD.
            const clockCreateMatch = line.match(/^create:\s*clock\(\s*(\d+(?:\.\d+)?)\s*\)\s*"([^"]+)"\s*(.*)$/i);
            if (clockCreateMatch) {
                const [, durationStr, name, flagsStr] = clockCreateMatch;
                const flags = {};
                (flagsStr.match(/(\w+)\s*=\s*(true|false)/gi) || []).forEach(pair => {
                    const [k, v] = pair.split('=').map(s => s.trim().toLowerCase());
                    flags[k] = v === 'true';
                });
                rules.push({
                    event: 'create_clock', name, duration: parseFloat(durationStr),
                    tick: !!flags.tick, shwscr: !!flags.shwscr, raw: line
                });
                continue;
            }

            // clock: <name>! finished=true <action> <entityType>? [key=value ...] [tpTo? <blockName>]
            // Fires every time the named clock finishes a countdown (which, for a tick=true
            // clock, is also the exact moment it resets and starts counting down again - so
            // "on finish" doubles as "on refresh", matching how a wave timer naturally works:
            // clear out the old wave right as the new one begins).
            const clockFinishMatch = line.match(/^clock:\s*(\S+?)!\s*finished\s*=\s*true\s+(.*)$/i);
            if (clockFinishMatch) {
                const [, clockName, rest] = clockFinishMatch;
                const tokens = rest.trim().split(/\s+/).filter(Boolean);
                const action = (tokens.shift() || '').toLowerCase();
                let entityType = null, tpToName = null;
                const flags = {};
                for (let i = 0; i < tokens.length; i++) {
                    const tok = tokens[i];
                    if (/^tpto\??$/i.test(tok)) { tpToName = tokens[++i]; continue; }
                    const eqIdx = tok.indexOf('=');
                    if (eqIdx !== -1) {
                        const k = tok.slice(0, eqIdx).toLowerCase();
                        const v = tok.slice(eqIdx + 1).toLowerCase();
                        flags[k] = v === 'true';
                        continue;
                    }
                    if (!entityType) entityType = tok.replace(/\?$/, '').toLowerCase();
                }
                rules.push({ event: 'clock_finished', clockName, action, entityType, flags, tpToName, raw: line });
                continue;
            }
        }
        return rules;
    }

    // Fires every rule of a given event type (start/death/key/timer) through the engine.
    // filter(rule) -> bool lets callers pick e.g. only OnKey:e rules.
    fireRules(event, player, filter) {
        if (!this.scriptRules) return;
        if (!this._ruleStates) this._ruleStates = new Map();
        this.scriptRules.forEach(rule => {
            if (rule.event !== event) return;
            if (filter && !filter(rule)) return;
            let st = this._ruleStates.get(rule); if (!st) this._ruleStates.set(rule, st = {});
            runRule(rule, { world: this, player, target: null, broadcast: event === 'key' }, st);
        });
    }

    // OnTimer:<n> rules: fire when the shared clock crosses a multiple of n seconds, so every
    // client fires on the same boundary without any network messages.
    updateTimerRules(player) {
        if (!this.scriptRules || !this.scriptRules.some(r => r.event === 'timer')) return;
        const now = World.syncedNow() / 1000;
        this.scriptRules.forEach(rule => {
            if (rule.event !== 'timer' || !(rule.seconds > 0)) return;
            const cycle = Math.floor(now / rule.seconds);
            if (rule._lastCycle === undefined) { rule._lastCycle = cycle; return; }
            if (cycle !== rule._lastCycle) {
                rule._lastCycle = cycle;
                if (!this._ruleStates) this._ruleStates = new Map();
                let st = this._ruleStates.get(rule); if (!st) this._ruleStates.set(rule, st = {});
                runRule(rule, { world: this, player, target: null, broadcast: false }, st);
            }
        });
    }

    // OnLowHealth:<n> rules: fire once each time health falls below n (re-arms when it rises again).
    updateHealthRules(player) {
        if (!this.scriptRules || !player) return;
        this.scriptRules.forEach(rule => {
            if (rule.event !== 'lowhealth') return;
            const below = !player.isDead && player.health < rule.threshold;
            if (below && !rule._armedFired) {
                rule._armedFired = true;
                if (!this._ruleStates) this._ruleStates = new Map();
                let st = this._ruleStates.get(rule); if (!st) this._ruleStates.set(rule, st = {});
                runRule(rule, { world: this, player, target: null, broadcast: false }, st);
            } else if (!below) rule._armedFired = false;
        });
    }

    // A world-changing command that another player's script triggered (see 'script_cmd').
    runRemoteCommand(cmd, args) {
        runCommand(cmd, args, { world: this, player: null, target: null, remote: true, broadcast: false });
    }

    setScript(text) {
        this.script = text || '';
        this.scriptRules = this.parseScript(this.script);
    }

    // Named colors supported by changecolor? (in addition to plain "#rrggbb" hex).
    static COLOR_NAMES = {
        red: 0xff0000, green: 0x00cc00, blue: 0x0066ff, yellow: 0xffdd00,
        orange: 0xff8800, purple: 0x9900cc, pink: 0xff66cc, white: 0xffffff,
        black: 0x111111, gray: 0x888888, grey: 0x888888, cyan: 0x00e5ff,
        brown: 0x7a4a2a, lime: 0x88ff00, magenta: 0xff00ff,
    };

    static parseColorArg(arg) {
        if (!arg) return 0xffffff;
        const s = String(arg).trim();
        if (s.startsWith('#')) {
            const hex = parseInt(s.slice(1), 16);
            return Number.isNaN(hex) ? 0xffffff : hex;
        }
        return World.COLOR_NAMES[s.toLowerCase()] ?? 0xffffff;
    }

    // Shared "world clock" used by every tick-based script system below (rising lava,
    // blinking colors, create:clock countdowns). Prefers the multiplayer room's clock-synced
    // time (room.getSyncedTime(), set up in index.html's WebsimSocket - every client measures
    // its offset from the host's clock, NTP-style) over each device's raw Date.now(), because
    // two computers' system clocks routinely disagree by seconds or minutes, which used to
    // show up as one player's rising lava being noticeably ahead of another's despite both
    // running the exact same "same real-world instant -> same height" formula. Falls back to
    // plain Date.now() when there's no room (e.g. no networking loaded, single-player) or
    // before the first sync round-trip has completed.
    static syncedNow() {
        try {
            if (typeof window !== 'undefined' && window.__nbloxRoom && typeof window.__nbloxRoom.getSyncedTime === 'function') {
                return window.__nbloxRoom.getSyncedTime();
            }
        } catch (e) {}
        return Date.now();
    }

    // Runs every OnTickUpdate:command? rule on a fixed timer (currently every 1.4s,
    // independent of framerate). Call this once per frame during gameplay.
    //
    // IMPORTANT: this used to be a per-client stopwatch that started counting from 0
    // whenever THAT client's map finished loading - so a friend joining a few seconds late
    // saw rising lava (etc.) a few ticks behind everyone else, and it would never catch up.
    // Instead, the "current tick number" is now derived straight from the system clock
    // (Date.now()), which every player's device already agrees on without any network
    // messages - so whoever asks "what tick are we on?" at the same real-world moment gets
    // the same answer, whether they've been in the game for an hour or just joined.
    updateScriptTicks(dt) {
        if (!this.scriptRules || this.scriptRules.length === 0) return;
        const TICK_INTERVAL = 1.4;
        const tickCount = Math.floor(World.syncedNow() / (TICK_INTERVAL * 1000));
        this.scriptRules.forEach((rule) => {
            if (rule.event !== 'tick') return;
            this.runTickScriptCommand(rule, tickCount);
        });
    }

    runTickScriptCommand(rule, tickCount) {
        switch (rule.command) {
            case 'changecolor': {
                // changecolor? <blockName> <colorName> - blinks the named block between its
                // current color and <colorName>, flipping every tick (~1.4s), so over two
                // ticks it goes original -> color -> original -> color ...
                const [blockName, colorArg] = rule.args;
                const target = this.items.find(o => o.name === blockName);
                if (!target || !target.material) return;
                const mat0 = Array.isArray(target.material) ? target.material[0] : target.material;
                if (target.userData._origColor === undefined) target.userData._origColor = mat0.color.getHex();

                // Purely a function of the shared tick count (see updateScriptTicks above) -
                // every client lands on the exact same on/off phase at the exact same
                // real-world moment, regardless of when they joined.
                const showAltColor = tickCount % 2 === 1;
                const applyHex = showAltColor ? World.parseColorArg(colorArg) : target.userData._origColor;
                const col = new THREE.Color(applyHex);
                if (Array.isArray(target.material)) target.material.forEach(m => m.color.copy(col));
                else target.material.color.copy(col);
                if (target.userData.serial) target.userData.serial.color = applyHex;
                break;
            }
            case 'rise': {
                // rise? <blockName> <maxSteps> [<stepSize>] - moves the named block up by
                // <stepSize> studs (default 1) every tick (~1.4s), for <maxSteps> ticks
                // (e.g. 120 ticks). Once it's risen <maxSteps> times, it snaps straight back
                // down to its original starting height and the whole climb starts over -
                // e.g. for rising/resetting lava, water, a platform, etc.
                const [blockName, maxStepsArg, stepArg] = rule.args;
                const target = this.items.find(o => o.name === blockName);
                if (!target) return;
                const maxSteps = Math.max(1, parseInt(maxStepsArg, 10) || 1);
                const step = stepArg !== undefined && stepArg !== '' ? parseFloat(stepArg) : 1;

                // Cached once per mesh, the first time we see it - at that point every
                // client's copy is still sitting at the map's original saved height (no
                // client has touched it yet), so it's the same value everywhere.
                if (target.userData._riseBaseY === undefined) target.userData._riseBaseY = target.position.y;

                // Purely a function of the shared tick count: same real-world moment ->
                // same cycle position -> same height, for every client, whether they've been
                // watching it rise the whole time or just walked in.
                const cyclePos = tickCount % (maxSteps + 1); // 0..maxSteps, then wraps to 0
                target.position.y = target.userData._riseBaseY + cyclePos * step;
                break;
            }
            default: {
                const fn = TICK_COMMANDS[rule.command];
                if (fn) fn(this, rule, World.syncedNow() / 1000, tickCount);
                else console.warn(`Unknown OnTickUpdate command "${rule.command}?" in rule: ${rule.raw}`);
            }
        }
    }

    // Runs every ifpart:touch <blockName> command? rule, once per frame during gameplay:
    // checks every unanchored (Anchored=false) part for AABB overlap against the named
    // target block, and if it's touching, runs the rule's command against the touching
    // part. Call this once per frame alongside updateScriptTicks(), from main.js.
    updatePartTouchScripts() {
        if (!this.scriptRules || this.scriptRules.length === 0) return;
        if (!this.dynamicObjects || this.dynamicObjects.length === 0) return;

        const partTouchRules = this.scriptRules.filter(r => r.event === 'parttouch');
        if (partTouchRules.length === 0) return;

        // Snapshot the moving-parts list before running any commands, since a command like
        // "delete" removes entries from this.dynamicObjects mid-loop (see removePart()) and
        // mutating the array we're iterating would skip/duplicate entries.
        const movingParts = this.dynamicObjects.slice();

        for (const rule of partTouchRules) {
            const target = this.items.find(o => o.name === rule.blockName);
            if (!target) continue;
            const targetBox = new THREE.Box3().setFromObject(target);

            for (const part of movingParts) {
                if (part === target) continue; // a part can't touch itself
                if (!part.parent) continue; // already removed by an earlier rule this frame
                const partBox = new THREE.Box3().setFromObject(part);
                if (!targetBox.intersectsBox(partBox)) continue;
                this.runPartTouchScriptCommand(rule, part);
            }
        }
    }

    runPartTouchScriptCommand(rule, part) {
        switch (rule.command) {
            case 'delete':
                this.removePart(part);
                break;
            default:
                // Any other command runs through the shared engine with the touching part as
                // the "target" (e.g. ifpart:touch lava explode? , color? ...).
                if (!runCommand(rule.command, rule.args, { world: this, player: null, target: part, broadcast: false })) {
                    console.warn(`Unknown ifpart:touch command "${rule.command}" in rule: ${rule.raw}`);
                }
        }
    }

    // Updates every `create: clock(...)` rule's countdown state. Call once per frame during
    // gameplay (main.js). Only handles tick=true (cyclic) clocks for real - the timer's
    // "current cycle number" is derived straight from the system clock (Date.now()), the
    // same trick used for OnTickUpdate: every player's device already agrees on what time it
    // is, so everyone computes the exact same remaining-time/finished-moment with zero
    // network messages needed, whether they've been playing for an hour or just joined.
    // A non-repeating (tick=false) clock instead just counts down once from whenever this
    // particular client reached this code (no cross-client sync attempt - there's no shared
    // "map start" instant to anchor a one-shot countdown to).
    updateClocks() {
        if (!this.scriptRules || this.scriptRules.length === 0) return;
        const createRules = this.scriptRules.filter(r => r.event === 'create_clock');
        const now = World.syncedNow() / 1000;

        createRules.forEach(rule => {
            let clock = this.clocks[rule.name];
            if (!clock) {
                clock = this.clocks[rule.name] = {
                    duration: rule.duration, tick: rule.tick, shwscr: rule.shwscr,
                    lastCycleIndex: -1, remaining: rule.duration, justFinished: false, npcs: []
                };
            }

            if (clock.tick) {
                const cycleIndex = Math.floor(now / clock.duration);
                if (clock.lastCycleIndex === -1) {
                    // First time we've ever evaluated this clock (e.g. just joined/loaded) -
                    // adopt the current cycle without treating it as "just finished".
                    clock.lastCycleIndex = cycleIndex;
                }
                clock.justFinished = cycleIndex !== clock.lastCycleIndex;
                clock.lastCycleIndex = cycleIndex;
                const elapsedInCycle = now % clock.duration;
                clock.remaining = clock.duration - elapsedInCycle;
            } else {
                // One-shot: count down from when we first saw it, then stop at 0.
                if (clock.startedAt === undefined) clock.startedAt = now;
                const elapsed = now - clock.startedAt;
                const prevRemaining = clock.remaining;
                clock.remaining = Math.max(0, clock.duration - elapsed);
                clock.justFinished = prevRemaining > 0 && clock.remaining <= 0;
            }
        });
    }

    // Fully removes a part spawned via createBlock/createPart from the world: takes it out
    // of the scene graph and every bookkeeping array (items/collidables/dynamicObjects/
    // killBricks/etc.) and frees its GPU resources, so a deleted part is really gone -
    // not just invisible, and not still tested for future collisions/touches.
    removePart(mesh) {
        if (!mesh) return;
        if (mesh.parent) mesh.parent.remove(mesh);

        const arrays = [this.items, this.collidables, this.dynamicObjects, this.killBricks, this.launchPads, this.teleporters, this.finishPads];
        for (const arr of arrays) {
            if (!arr) continue;
            const i = arr.indexOf(mesh);
            if (i !== -1) arr.splice(i, 1);
        }

        if (mesh.geometry) mesh.geometry.dispose();
        if (Array.isArray(mesh.material)) mesh.material.forEach(m => m.dispose());
        else if (mesh.material) mesh.material.dispose();
    }

    // Attaches/updates/removes a PointLight "welded" to a part, so blocks can act as real
    // light sources (lamps, house lighting, etc.) - not just visually colored/glowing, but
    // actually lighting up their surroundings. Stored under mesh.userData._light so it can
    // be found again to update or remove later (see main.js's Properties panel "Light"
    // section). Persists automatically through World.serialize()/loadFromData() as part of
    // the part's normal props (props.light), same mechanism as material/weaponType.
    applyPartLight(mesh, lightProps) {
        if (!mesh) return;
        if (mesh.userData._light) {
            mesh.remove(mesh.userData._light);
            mesh.userData._light.dispose && mesh.userData._light.dispose();
            mesh.userData._light = null;
        }
        if (mesh.userData._lightGlow) {
            mesh.remove(mesh.userData._lightGlow);
            mesh.userData._lightGlow.geometry.dispose();
            mesh.userData._lightGlow.material.dispose();
            mesh.userData._lightGlow = null;
        }
        if (!lightProps || !lightProps.enabled) {
            if (mesh.userData.serial) {
                mesh.userData.serial.props = Object.assign({}, mesh.userData.serial.props, { light: null });
            }
            return;
        }

        const color = lightProps.color !== undefined ? lightProps.color : 0xffffaa;
        // Was 1.5 - felt weak, especially against a properly-darkened night sky now that
        // the skybox actually dims too (see setSkyboxDarkness). Brighter default so a
        // placed light reads clearly instead of being a faint glow.
        const intensity = lightProps.intensity !== undefined ? lightProps.intensity : 2.4;
        // Range used to default to 12 studs, which barely lit the block it was on - a real
        // room/house light needs to reach well beyond its own block, so the default (and the
        // Properties panel slider's max) is much bigger now.
        const distance = lightProps.distance !== undefined ? lightProps.distance : 30;

        const light = new THREE.PointLight(new THREE.Color(color), intensity, distance);
        light.position.set(0, 0, 0); // centered on the part - simplest, works for any shape/size
        // Real shadows: other blocks/parts now actually block this light instead of it
        // shining straight through walls/floors. Modest shadow-map size keeps this cheap
        // enough to have several lights in a scene (e.g. a whole house) without tanking FPS.
        // PCFSoft (set on the renderer) blurs the edges so they don't look hard/jagged.
        light.castShadow = true;
        light.shadow.mapSize.set(512, 512);
        light.shadow.radius = 3; // extra softness on top of PCFSoft's own blur
        light.shadow.camera.near = 0.5;
        light.shadow.camera.far = Math.max(distance, 1);
        light.shadow.bias = -0.002;
        mesh.add(light);
        mesh.userData._light = light;

        // Visible glow: a small unlit (MeshBasicMaterial, so it isn't itself shaded dark by
        // other lights/shadows) sphere at the light's position, so the light source actually
        // looks like something is glowing there - like a bulb/orb - rather than light coming
        // from an invisible point in mid-air. Brightened/blended toward white at higher
        // intensity so a strong light actually looks like it's glowing hot, not just a flat
        // dot of its base color.
        const glowRadius = 0.2 + Math.min(intensity, 4) * 0.09;
        const glowColor = new THREE.Color(color).lerp(new THREE.Color(0xffffff), Math.min(intensity / 5, 0.5));
        const glow = new THREE.Mesh(
            new THREE.SphereGeometry(glowRadius, 12, 12),
            new THREE.MeshBasicMaterial({ color: glowColor })
        );
        glow.position.set(0, 0, 0);
        mesh.add(glow);
        mesh.userData._lightGlow = glow;

        if (mesh.userData.serial) {
            mesh.userData.serial.props = Object.assign({}, mesh.userData.serial.props, {
                light: { enabled: true, color, intensity, distance }
            });
        }
    }

    // Terrain: a Roblox-Terrain-inspired grass/basalt landscape patch. Height comes from
    // deterministic seeded noise (see fractalNoise2D above) rather than being hand-sculpted,
    // and grass vs. rock is chosen automatically per-pixel by how steep that spot is (see
    // buildTerrainMaterial) - matching Roblox's own terrain material. On top of that, the
    // Sculpt brush (main.js) can raise/lower/smooth/paint specific spots by hand; those
    // hand-edits are passed in as `options.edits` (a sparse {heights:{idx:h}, paint:{idx:v}}
    // diff against the procedural base - see getTerrainEdits() below) so re-loading a
    // sculpted terrain only needs to save the bits that were actually hand-edited, not a
    // full per-vertex heightmap.
    createTerrain(x, y, z, options = {}) {
        const size = options.size || 60;
        const segments = Math.min(160, Math.max(8, options.segments || 80));
        const seed = options.seed !== undefined ? options.seed : Math.floor(Math.random() * 1000000);
        const heightScale = options.heightScale !== undefined ? options.heightScale : 9;
        const roughness = options.roughness !== undefined ? options.roughness : 1;

        const geo = new THREE.PlaneGeometry(size, size, segments, segments);
        geo.rotateX(-Math.PI / 2); // horizontal, so noise below is a height (Y), not a depth

        const pos = geo.attributes.position;
        const paintArr = new Float32Array(pos.count).fill(-1); // -1 = no paint override
        for (let i = 0; i < pos.count; i++) {
            const vx = pos.getX(i), vz = pos.getZ(i);
            const n = fractalNoise2D(vx, vz, seed, roughness); // ~0..1
            pos.setY(i, (n - 0.5) * 2 * heightScale);
        }
        geo.setAttribute('paintBlend', new THREE.BufferAttribute(paintArr, 1));

        const edits = options.edits;
        if (edits && edits.heights) {
            for (const idxStr in edits.heights) pos.setY(Number(idxStr), edits.heights[idxStr]);
        }
        if (edits && edits.paint) {
            const paintAttr = geo.attributes.paintBlend;
            for (const idxStr in edits.paint) paintAttr.setX(Number(idxStr), edits.paint[idxStr]);
            paintAttr.needsUpdate = true;
        }

        pos.needsUpdate = true;
        geo.computeVertexNormals();

        const material = buildTerrainMaterial();
        const mesh = new THREE.Mesh(geo, material);
        mesh.position.set(x, y, z);
        mesh.name = 'Terrain';
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.userData.serial = {
            type: 'terrain', w: size, h: heightScale, d: size, color: 0, flags: ['static'],
            props: { size, segments, seed, heightScale, roughness, edits: edits || null }
        };

        this.mapGroup.add(mesh);
        this.items.push(mesh);
        this.collidables.push(mesh);
        mesh.userData.collide = true;
        return mesh;
    }

    // Sculpt brush: raises/lowers/flattens/smooths height, or paints a forced grass/rock
    // spot, within `brushSize` studs of `worldPoint` (falls off smoothly toward the edge,
    // like a real brush rather than a hard-edged circle). Call once per frame while the
    // mouse is held over the terrain in Sculpt mode (see main.js) - each call is one "dab".
    sculptTerrain(mesh, worldPoint, mode, brushSize = 6, strength = 1) {
        if (!mesh || !mesh.geometry) return false;
        const geo = mesh.geometry;
        const pos = geo.attributes.position;
        const paintAttr = geo.attributes.paintBlend;
        const segments = (mesh.userData.serial && mesh.userData.serial.props && mesh.userData.serial.props.segments) || 80;
        const cols = segments + 1;
        const localPoint = mesh.worldToLocal(worldPoint.clone());
        let changed = false;

        for (let i = 0; i < pos.count; i++) {
            const vx = pos.getX(i), vz = pos.getZ(i);
            const dx = vx - localPoint.x, dz = vz - localPoint.z;
            const dist = Math.sqrt(dx * dx + dz * dz);
            if (dist > brushSize) continue;
            const t = 1 - dist / brushSize;
            const falloff = t * t * (3 - 2 * t); // smoothstep - soft brush edge
            changed = true;

            if (mode === 'raise') {
                pos.setY(i, pos.getY(i) + strength * falloff * 0.6);
            } else if (mode === 'lower') {
                pos.setY(i, pos.getY(i) - strength * falloff * 0.6);
            } else if (mode === 'flatten') {
                pos.setY(i, pos.getY(i) + (localPoint.y - pos.getY(i)) * falloff * 0.35);
            } else if (mode === 'smooth') {
                // Average with the 4 grid-adjacent vertices (PlaneGeometry vertices are laid
                // out row-major, so neighbors are simple index arithmetic) - a cheap stand-in
                // for a real Laplacian smooth, good enough to soften brush strokes/noise.
                const row = Math.floor(i / cols), col = i % cols;
                let sum = pos.getY(i), n = 1;
                if (col > 0) { sum += pos.getY(i - 1); n++; }
                if (col < cols - 1) { sum += pos.getY(i + 1); n++; }
                if (row > 0) { sum += pos.getY(i - cols); n++; }
                if (row < cols - 1) { sum += pos.getY(i + cols); n++; }
                const avg = sum / n;
                pos.setY(i, pos.getY(i) + (avg - pos.getY(i)) * falloff * 0.5);
            } else if (mode === 'paintGrass' && paintAttr) {
                paintAttr.setX(i, falloff > 0.5 ? 0 : paintAttr.getX(i));
            } else if (mode === 'paintRock' && paintAttr) {
                paintAttr.setX(i, falloff > 0.5 ? 1 : paintAttr.getX(i));
            }
        }

        if (changed) {
            pos.needsUpdate = true;
            geo.computeVertexNormals();
            if (paintAttr && (mode === 'paintGrass' || mode === 'paintRock')) paintAttr.needsUpdate = true;
        }
        return changed;
    }

    // Computes a sparse diff between the terrain's CURRENT geometry and what its procedural
    // base (same seed/roughness/heightScale) would look like untouched - only the vertices a
    // sculpt brush actually changed show up here. Called after a sculpt stroke ends (main.js)
    // to refresh userData.serial.props.edits, which is what actually gets saved/published -
    // so a heavily-sculpted terrain still only pays URL-size cost for what was hand-edited,
    // not a full per-vertex heightmap regardless of how big/detailed the terrain is.
    getTerrainEdits(mesh) {
        const props = mesh.userData.serial && mesh.userData.serial.props;
        if (!props) return null;
        const { seed, roughness, heightScale } = props;
        const pos = mesh.geometry.attributes.position;
        const paintAttr = mesh.geometry.attributes.paintBlend;
        const heights = {};
        const paint = {};
        for (let i = 0; i < pos.count; i++) {
            const vx = pos.getX(i), vz = pos.getZ(i);
            const baseH = (fractalNoise2D(vx, vz, seed, roughness) - 0.5) * 2 * heightScale;
            const curH = pos.getY(i);
            if (Math.abs(curH - baseH) > 0.01) heights[i] = Math.round(curH * 1000) / 1000;
            if (paintAttr) {
                const p = paintAttr.getX(i);
                if (p >= 0) paint[i] = p;
            }
        }
        if (Object.keys(heights).length === 0 && Object.keys(paint).length === 0) return null;
        return { heights, paint };
    }

    // Bird: simple decorative prop that bobs/drifts in place (spawned via the Studio
    // toolbox's "Bird" button). Lives here (rather than inline in main.js) so the exact
    // same construction code runs both when you place one AND when a saved/published map
    // is reloaded - previously it was only ever built in main.js's click handler with no
    // userData.serial, so World.serialize() silently skipped it and it vanished from any
    // saved/published game.
    createBird(x, y, z) {
        const birdGeom = new THREE.BoxGeometry(1, 0.6, 0.6);
        boxUnwrapUVs(birdGeom);
        const birdMat = new THREE.MeshStandardMaterial({ color: 0xffcc00 });
        const bird = new THREE.Mesh(birdGeom, birdMat);
        bird.position.set(x, y, z);
        bird.name = 'Bird';
        bird.userData._bird = { time: 0, speed: 1 + Math.random(), baseY: y };
        bird.userData.serial = { type: 'bird', w: 1, h: 0.6, d: 0.6, color: 0xffcc00, flags: ['static'], props: {} };

        this.mapGroup.add(bird);
        this.items.push(bird);

        this.animated.push({
            mesh: bird,
            time: 0,
            update: (dt, obj) => {
                obj.time += dt * obj.mesh.userData._bird.speed;
                obj.mesh.position.x += Math.cos(obj.time) * 0.02 * 10 * dt * 60;
                obj.mesh.position.y = obj.mesh.userData._bird.baseY + Math.sin(obj.time * 2) * 0.8;
                obj.mesh.rotation.y = Math.sin(obj.time) * 0.3;
            }
        });

        return bird;
    }

    // Text Block: a thin, semi-transparent "glass sign" the player can write text on (e.g.
    // signs, labels, instructions). Text is rendered into a small canvas and used as a
    // texture, so any font/wrap logic is plain 2D canvas drawing - no external font/label
    // library needed. The canvas is kept on userData so updateTextBlockContent() can redraw
    // it in place later (editing the text in Properties doesn't need to rebuild the mesh).
    createTextBlock(x, y, z, text = 'Text', options = {}) {
        const w = options.w || 4, h = options.h || 2, d = options.d || 0.3;
        const textColor = options.textColor !== undefined ? options.textColor : 0x000000;

        const geo = new THREE.BoxGeometry(w, h, d);
        const canvas = document.createElement('canvas');
        canvas.width = 512;
        canvas.height = 256;

        // The 4 "edge" faces (sides/top/bottom) just get a plain translucent glass tint...
        const glassMat = new THREE.MeshPhysicalMaterial({
            color: 0xbfe8ff, transparent: true, opacity: 0.22, roughness: 0.05, metalness: 0,
            side: THREE.DoubleSide
        });
        // ...while front/back get the actual text, drawn on a matching glass-tinted backdrop
        // so the whole block reads as one consistent pane, not just two random faces.
        const textTexture = this._drawTextTexture(canvas, text, textColor);
        const textMat = new THREE.MeshBasicMaterial({ map: textTexture, transparent: true, side: THREE.DoubleSide });

        // BoxGeometry's default face-group order is [+x, -x, +y, -y, +z, -z].
        const mats = [glassMat, glassMat, glassMat, glassMat, textMat, textMat];

        const mesh = new THREE.Mesh(geo, mats);
        mesh.position.set(x, y, z);
        mesh.name = 'TextBlock';
        mesh.userData._textCanvas = canvas;
        mesh.userData.serial = {
            type: 'text_block', w, h, d, color: 0xbfe8ff, flags: ['static'],
            props: { text, textColor }
        };

        this.mapGroup.add(mesh);
        this.items.push(mesh);
        // Solid like a normal block (you can stand on/bump into the glass), matching how a
        // real sign or glass panel would behave.
        this.collidables.push(mesh);
        mesh.userData.collide = true;
        return mesh;
    }

    // Renders `text` onto `canvas` (word-wrapped, auto-shrinking font, centered) and returns
    // a fresh CanvasTexture. Shared by createTextBlock() and updateTextBlockContent() so
    // both the initial build and later edits use identical layout logic.
    _drawTextTexture(canvas, text, textColorHex) {
        const ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        // Translucent glass-tinted backdrop matching the block's other 4 faces.
        ctx.fillStyle = 'rgba(210, 235, 255, 0.28)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        ctx.fillStyle = '#' + new THREE.Color(textColorHex ?? 0x000000).getHexString();
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        const words = String(text || '').split(/\s+/).filter(Boolean);
        const maxWidth = canvas.width - 40;
        let fontSize = 48;
        let lines = [];

        const wrapAtCurrentSize = () => {
            ctx.font = `bold ${fontSize}px sans-serif`;
            lines = [];
            let line = '';
            for (const word of words) {
                const test = line ? line + ' ' + word : word;
                if (line && ctx.measureText(test).width > maxWidth) {
                    lines.push(line);
                    line = word;
                } else {
                    line = test;
                }
            }
            if (line) lines.push(line);
        };
        wrapAtCurrentSize();
        // Shrink the font until every line fits vertically too, so long text degrades
        // gracefully instead of spilling off the block.
        while (lines.length * (fontSize * 1.2) > canvas.height - 30 && fontSize > 16) {
            fontSize -= 4;
            wrapAtCurrentSize();
        }

        const lineHeight = fontSize * 1.2;
        const startY = canvas.height / 2 - ((lines.length - 1) * lineHeight) / 2;
        lines.forEach((line, i) => ctx.fillText(line, canvas.width / 2, startY + i * lineHeight));

        const tex = new THREE.CanvasTexture(canvas);
        tex.needsUpdate = true;
        return tex;
    }

    // Redraws a Text Block's content in place (called from the Properties panel when the
    // text/color is edited) - reuses the same canvas + geometry, just swaps the texture, so
    // it's cheap and doesn't disturb the block's position/selection/transform gizmo.
    updateTextBlockContent(mesh, text, textColor) {
        if (!mesh || !mesh.userData || !mesh.userData._textCanvas) return;
        const resolvedColor = textColor !== undefined ? textColor : (mesh.userData.serial && mesh.userData.serial.props && mesh.userData.serial.props.textColor) || 0x000000;
        const newTex = this._drawTextTexture(mesh.userData._textCanvas, text, resolvedColor);

        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        mats.forEach(m => {
            if (m.map) {
                m.map.dispose();
                m.map = newTex;
                m.needsUpdate = true;
            }
        });

        if (mesh.userData.serial) {
            mesh.userData.serial.props = Object.assign({}, mesh.userData.serial.props, { text, textColor: resolvedColor });
        }
    }

    serialize() {
        const data = [];
        // Save BGM as a special meta entry or property
        if (this.bgm) {
            data.push({ type: 'meta_bgm', url: this.bgm });
        }
        if (this.script) {
            data.push({ type: 'meta_script', text: this.script });
        }
        // Only bother saving these if they differ from the defaults - keeps old/simple maps'
        // saved data from growing for no reason.
        if (this.lighting && this.lighting.brightness !== 0.75) {
            data.push({ type: 'meta_lighting', brightness: this.lighting.brightness });
        }
        if (this.cameraMode && this.cameraMode !== 'third') {
            data.push({ type: 'meta_camera', mode: this.cameraMode });
        }

        // Vehicles (toolbox cars) - previously not saved at all, so any car placed via the
        // Toolbox vanished the moment the map was saved/reloaded/published. Persist the ones
        // still intact (a mid-explosion wreck isn't worth restoring) along with their color
        // and crash-explosion preference.
        this.vehicles.forEach(v => {
            if (v.destroyed) return;
            data.push({
                type: 'vehicle',
                x: v.mesh.position.x,
                y: v.mesh.position.y,
                z: v.mesh.position.z,
                ry: v.mesh.rotation.y,
                color: v.color,
                id: v.id,
                explodeOnCrash: v.explodeOnCrash
            });
        });

        this.items.forEach(obj => {
            if (obj.userData && obj.userData.serial) {
                const s = obj.userData.serial;
                data.push({
                    type: s.type,
                    name: obj.name || undefined, // custom part name, used by block scripts (OnTouch:<name> ...)
                    x: obj.position.x,
                    y: obj.position.y,
                    z: obj.position.z,
                    w: s.w, h: s.h, d: s.d, // Dimensions (if baked)
                    sx: obj.scale.x, // Scale (if not baked)
                    sy: obj.scale.y,
                    sz: obj.scale.z,
                    rx: obj.rotation.x,
                    ry: obj.rotation.y,
                    rz: obj.rotation.z,
                    color: s.color, // integer
                    flags: s.flags,
                    props: s.props, // extra free-form data (e.g. RigBot behavior/appearance)
                    // Anchored defaults to true (matches the old, always-static behavior) so
                    // existing saved maps keep working exactly as before.
                    anchored: obj.userData.anchored !== false,
                    collide: obj.userData.collide !== false,
                    // If this part is welded onto a RigBot (Object3D parent, not mapGroup),
                    // remember which rig so it can be re-attached on load. x/y/z/rx/ry/rz
                    // above are already in the rig's local space in that case, which is
                    // exactly what re-parenting on load needs.
                    parentRigId: (obj.parent && obj.parent.userData && obj.parent.userData.isRig)
                        ? obj.parent.userData.id : null
                });
            }
        });
        return data;
    }

    loadFromData(data) {
        this.clear();
        if (!Array.isArray(data) || data.length === 0) {
            console.warn('World data was missing/invalid/empty - loading a default platform instead so the player has a floor to spawn on.');
            this.setupPlatform();
            return;
        }

        // Sets up Anchored=false objects for gravity, and queues Anchored=true objects
        // that were welded to a RigBot for main.js to re-attach once rigs exist.
        this._applyAnchorState = (mesh, d) => {
            mesh.userData.anchored = d.anchored !== false;
            if (!mesh.userData.anchored) {
                mesh.userData.velocityY = 0;
                this.dynamicObjects.push(mesh);
            } else if (d.parentRigId) {
                this.pendingWelds.push({ mesh, parentRigId: d.parentRigId });
            }
            // CanCollide=false: addToWorld() already put it in this.collidables (since it
            // was created with the 'static' flag), so take it back out.
            if (d.collide === false && mesh.userData.collide) {
                mesh.userData.collide = false;
                const ci = this.collidables.indexOf(mesh);
                if (ci !== -1) this.collidables.splice(ci, 1);
            }
        };

        let placedCount = 0;
        data.forEach(d => {
            try {
                if (d.type === 'meta_bgm') {
                    this.bgm = d.url;
                } else if (d.type === 'meta_script') {
                    this.setScript(d.text);
                } else if (d.type === 'meta_lighting') {
                    this.lighting = { brightness: typeof d.brightness === 'number' ? d.brightness : 0.75 };
                } else if (d.type === 'meta_camera') {
                    this.cameraMode = d.mode === 'first' ? 'first' : 'third';
                } else if (d.type === 'block' || d.type === 'box') {
                    const mesh = this.createBlock(d.x, d.y, d.z, d.w, d.h, d.d, d.color, d.flags, d.props && d.props.material);
                    mesh.rotation.set(d.rx || 0, d.ry || 0, d.rz || 0);
                    mesh.scale.set(d.sx || 1, d.sy || 1, d.sz || 1);
                    if (d.name) mesh.name = d.name;
                    this._applyAnchorState(mesh, d);
                    if (d.props && d.props.light) this.applyPartLight(mesh, d.props.light);
                    placedCount++;
                } else if (d.type === 'sphere' || d.type === 'cylinder' || d.type === 'wedge') {
                    const mesh = this.createPart(d.type, d.x, d.y, d.z, {x:d.w, y:d.h, z:d.d}, d.color, d.flags, d.props && d.props.material);
                    mesh.rotation.set(d.rx || 0, d.ry || 0, d.rz || 0);
                    mesh.scale.set(d.sx || 1, d.sy || 1, d.sz || 1);
                    if (d.name) mesh.name = d.name;
                    this._applyAnchorState(mesh, d);
                    if (d.props && d.props.light) this.applyPartLight(mesh, d.props.light);
                    placedCount++;
                } else if (d.type === 'vehicle') {
                    const car = new Vehicle(this.scene, d.x, d.y, d.z, d.color !== undefined ? d.color : 0xff0000, d.explodeOnCrash !== false, d.id || ('veh-' + Math.round(d.x) + '_' + Math.round(d.y) + '_' + Math.round(d.z)));
                    car.mesh.rotation.y = d.ry || 0;
                    this.vehicles.push(car);
                    placedCount++;
                } else if (d.type === 'bird') {
                    const mesh = this.createBird(d.x, d.y, d.z);
                    if (d.name) mesh.name = d.name;
                    placedCount++;
                } else if (d.type === 'rigbot') {
                    // Can't build the player-model mesh here; hand it off to main.js after load.
                    this.pendingRigs.push(d);
                    placedCount++;
                } else if (d.type === 'model3d') {
                    // Can't parse GLB binary data here (needs GLTFLoader in main.js);
                    // hand it off to main.js after load, same pattern as pendingRigs.
                    this.pendingModels.push(d);
                    placedCount++;
                } else if (d.type === 'text_block') {
                    const props = d.props || {};
                    const mesh = this.createTextBlock(d.x, d.y, d.z, props.text || 'Text', {
                        w: d.w, h: d.h, d: d.d, textColor: props.textColor
                    });
                    mesh.rotation.set(d.rx || 0, d.ry || 0, d.rz || 0);
                    mesh.scale.set(d.sx || 1, d.sy || 1, d.sz || 1);
                    if (d.name) mesh.name = d.name;
                    this._applyAnchorState(mesh, d);
                    if (d.props && d.props.light) this.applyPartLight(mesh, d.props.light);
                    placedCount++;
                } else if (d.type === 'terrain') {
                    const props = d.props || {};
                    const mesh = this.createTerrain(d.x, d.y, d.z, {
                        size: props.size, segments: props.segments, seed: props.seed,
                        heightScale: props.heightScale, roughness: props.roughness,
                        edits: props.edits || null
                    });
                    if (d.name) mesh.name = d.name;
                    placedCount++;
                } else if (d.type === 'weapon_pickup') {
                    this.createWeaponPickup(d.x, d.y, d.z, (d.props && d.props.weaponType) || 'rocketlauncher');
                } else if (d.type === 'key_pickup') {
                    const props = d.props || {};
                    this.createKeyPickup(d.x, d.y, d.z, props.keyId || '', props.pickupId);
                    placedCount++;
                } else if (d.type === 'door') {
                    const props = d.props || {};
                    const mesh = this.createDoor(d.x, d.y, d.z, d.w || 3, d.h || 5, d.d || 0.5, d.color, props.opensWithKeyId || '', props.reopenDelay, props.doorId);
                    mesh.rotation.set(d.rx || 0, d.ry || 0, d.rz || 0);
                    mesh.scale.set(d.sx || 1, d.sy || 1, d.sz || 1);
                    if (d.name) mesh.name = d.name;
                    placedCount++;
                } else if (d.type === 'weapon_rocketlauncher') {
                    // Legacy save format from before Sword existed - always a rocket launcher.
                    this.createWeaponPickup(d.x, d.y, d.z, 'rocketlauncher');
                    placedCount++;
                }
            } catch (e) {
                console.warn('Skipped a corrupted world object during load:', e, d);
            }
        });

        // If everything in the data was just metadata (e.g. only a music entry) and no
        // actual parts got placed, fall back to a default floor so there's still something
        // to stand on instead of an empty void.
        if (placedCount === 0) {
            console.warn('World data contained no placeable objects - loading a default platform instead.');
            this.setupPlatform();
        }
    }

    // Builds a weapon pickup: a small stand-alone model the player can walk up to and press
    // E to equip in-game. No external assets needed (plain primitives), so - unlike
    // RigBots/3D models - it can be fully reconstructed right here on load. weaponType picks
    // which model/behavior it is; more can be added here later without touching save/load,
    // since they all share the same generic 'weapon_pickup' serialized type + props.weaponType.
    createWeaponPickup(x, y, z, weaponType = 'rocketlauncher') {
        const group = new THREE.Group();

        if (weaponType === 'nokia') {
            // Real GLB model (a "PSX-style Nokia phone") rather than built from primitives
            // like the others - loaded asynchronously, so the group exists (and can be
            // positioned/picked up/serialized) immediately, with the actual visual mesh
            // filled in a moment later once the file finishes parsing.
            const loader = new GLTFLoader();
            loader.load('./models/nokia.glb', (gltf) => {
                const model = gltf.scene || gltf.scenes[0];
                model.traverse((c) => { if (c.isMesh) { c.castShadow = true; c.receiveShadow = true; } });
                // Auto-fit to a hand-held size, same technique as the GLB hat models.
                const box = new THREE.Box3().setFromObject(model);
                const size = new THREE.Vector3();
                box.getSize(size);
                const maxDim = Math.max(size.x, size.y, size.z) || 1;
                const fitScale = 0.5 / maxDim;
                model.scale.setScalar(fitScale);
                const box2 = new THREE.Box3().setFromObject(model);
                model.position.y -= (box2.min.y + box2.max.y) / 2; // center vertically on the group origin
                group.add(model);
            }, undefined, (err) => {
                console.warn('Failed to load Nokia model:', err);
            });
            group.name = 'Nokia';
        } else if (weaponType === 'sword') {
            const bladeMat = new THREE.MeshStandardMaterial({ color: 0xd8d8d8, metalness: 0.7, roughness: 0.25 });
            const hiltMat = new THREE.MeshStandardMaterial({ color: 0x4a2e14, roughness: 0.8 });
            const guardMat = new THREE.MeshStandardMaterial({ color: 0xc9a227, metalness: 0.6, roughness: 0.4 });

            const blade = new THREE.Mesh(new THREE.BoxGeometry(0.12, 1.1, 0.035), bladeMat);
            blade.position.set(0, 0.75, 0);
            group.add(blade);

            const tip = new THREE.Mesh(new THREE.ConeGeometry(0.085, 0.22, 4), bladeMat);
            tip.position.set(0, 1.41, 0);
            tip.rotation.y = Math.PI / 4;
            group.add(tip);

            const guard = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.08, 0.08), guardMat);
            guard.position.set(0, 0.15, 0);
            group.add(guard);

            const grip = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.35, 8), hiltMat);
            grip.position.set(0, -0.05, 0);
            group.add(grip);

            const pommel = new THREE.Mesh(new THREE.SphereGeometry(0.07, 8, 8), guardMat);
            pommel.position.set(0, -0.24, 0);
            group.add(pommel);

            group.name = 'Sword';
        } else if (weaponType === 'buildtool') {
            // Simple hammer shape (handle + head) built from primitives, like Sword/Rocket
            // Launcher - no GLB needed for this one.
            const handleMat = new THREE.MeshStandardMaterial({ color: 0x5a3b1e, roughness: 0.85 });
            const headMat = new THREE.MeshStandardMaterial({ color: 0x888888, metalness: 0.6, roughness: 0.35 });

            const handle = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.06, 0.9, 8), handleMat);
            handle.position.set(0, -0.1, 0);
            group.add(handle);

            const head = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.22, 0.22), headMat);
            head.position.set(0, 0.38, 0);
            group.add(head);

            const claw = new THREE.Mesh(new THREE.ConeGeometry(0.1, 0.22, 4), headMat);
            claw.position.set(0.3, 0.38, 0);
            claw.rotation.z = -Math.PI / 2;
            group.add(claw);

            group.name = 'BuildTool';
        } else {
            weaponType = 'rocketlauncher';
            const bodyMat = new THREE.MeshLambertMaterial({ color: 0x2b2b2b });
            const tubeMat = new THREE.MeshLambertMaterial({ color: 0x585858 });

            const tube = new THREE.Mesh(new THREE.CylinderGeometry(0.18, 0.24, 1.6, 10), tubeMat);
            tube.rotation.z = Math.PI / 2;
            group.add(tube);

            const grip = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.5, 0.16), bodyMat);
            grip.position.set(-0.45, -0.35, 0);
            group.add(grip);

            const sight = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.08, 0.08), bodyMat);
            sight.position.set(0.35, 0.26, 0);
            group.add(sight);

            group.name = 'RocketLauncher';
        }

        group.position.set(x || 0, y || 0, z || 0);
        group.userData = {
            isWeaponPickup: true,
            weaponType,
            serial: { type: 'weapon_pickup', w: 1, h: 1, d: 1, color: 0x2b2b2b, flags: [], props: { weaponType } }
        };

        // Not passed through addToWorld()'s 'static' flag on purpose - a pickup shouldn't
        // block player movement, just sit there until collected.
        this.mapGroup.add(group);
        this.items.push(group);
        return group;
    }

    // Builds a Key: a small pickup the player walks into (see main.js's updateKeyPickups)
    // to add keyId to their held-keys inventory, then vanishes (for everyone - see the
    // 'key_collected' network message in main.js). keyId is a free-form string set in the
    // Properties panel; a Door whose "Opens With Key ID" matches it will let the holder pass.
    // pickupId is a separate, auto-generated ID used only to tell this exact key instance
    // apart from any other on the network (two keys can share the same keyId on purpose, to
    // both open the same door) - it's baked into the saved map data so it's identical for
    // every client that loads it, unlike a fresh Date.now() which would differ per client.
    createKeyPickup(x, y, z, keyId = '', pickupId = null) {
        const group = new THREE.Group();

        const bowMat = new THREE.MeshStandardMaterial({ color: 0xffd54a, metalness: 0.75, roughness: 0.3 });
        const shaftMat = new THREE.MeshStandardMaterial({ color: 0xffe082, metalness: 0.75, roughness: 0.3 });

        const bow = new THREE.Mesh(new THREE.TorusGeometry(0.22, 0.06, 8, 16), bowMat);
        bow.position.set(0, 0.28, 0);
        bow.rotation.x = Math.PI / 2;
        group.add(bow);

        const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.55, 8), shaftMat);
        shaft.position.set(0, -0.1, 0);
        group.add(shaft);

        const tooth1 = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.08, 0.08), shaftMat);
        tooth1.position.set(0.12, -0.34, 0);
        group.add(tooth1);
        const tooth2 = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.08, 0.08), shaftMat);
        tooth2.position.set(0.1, -0.2, 0);
        group.add(tooth2);

        group.traverse(c => { if (c.isMesh) { c.castShadow = true; c.receiveShadow = true; } });

        group.position.set(x || 0, y || 0, z || 0);
        group.name = 'Key';
        group.userData = {
            isKeyPickup: true,
            keyId: keyId || '',
            pickupId: pickupId || ('key-' + Date.now() + '-' + Math.floor(Math.random() * 1e6)),
            collected: false,
            serial: { type: 'key_pickup', w: 1, h: 1, d: 1, color: 0xffd54a, flags: [], props: { keyId: keyId || '' } }
        };
        group.userData.serial.props.pickupId = group.userData.pickupId;

        // Not passed through addToWorld()'s 'static' flag - a key shouldn't block movement.
        this.mapGroup.add(group);
        this.items.push(group);
        return group;
    }

    // Builds a Door: an ordinary solid block (reuses createBlock for geometry/material/
    // collision) plus the key-lock behavior main.js's updateDoors() reads every frame:
    // opensWithKeyId must match a key the player is holding to trigger it, reopenDelay is how
    // many seconds it stays passable (CanCollide off) before automatically re-locking.
    // doorId, like a key's pickupId, is baked into the saved map data so every client agrees
    // on which physical door a 'door_open' network message refers to.
    createDoor(x, y, z, w = 3, h = 5, d = 0.5, color = 0x6d4a2b, opensWithKeyId = '', reopenDelay = 3, doorId = null) {
        const mesh = this.createBlock(x, y, z, w, h, d, color, ['static'], 'wood');
        mesh.name = 'Door';
        const id = doorId || ('door-' + Date.now() + '-' + Math.floor(Math.random() * 1e6));
        mesh.userData.isDoor = true;
        mesh.userData.doorId = id;
        mesh.userData.opensWithKeyId = opensWithKeyId || '';
        mesh.userData.reopenDelay = (typeof reopenDelay === 'number' && reopenDelay >= 0) ? reopenDelay : 3;
        mesh.userData.doorOpenUntil = 0;
        mesh.userData.serial.type = 'door';
        mesh.userData.serial.props = Object.assign({}, mesh.userData.serial.props, {
            doorId: id,
            opensWithKeyId: mesh.userData.opensWithKeyId,
            reopenDelay: mesh.userData.reopenDelay
        });
        return mesh;
    }

    addToWorld(mesh, types = ['static']) {
        this.mapGroup.add(mesh);
        this.items.push(mesh);
        if (types.includes('static')) this.collidables.push(mesh);
        // CanCollide defaults to true for anything solid, matching the properties panel's
        // checkbox default (checked). Toggling it off later just removes it from
        // this.collidables (see main.js's setPartCollide), so the player walks through it.
        mesh.userData.collide = types.includes('static');
        if (types.includes('kill')) this.killBricks.push(mesh);
        if (types.includes('launch')) this.launchPads.push(mesh);
        if (types.includes('teleport')) this.teleporters.push(mesh);
        if (types.includes('finish')) this.finishPads.push(mesh);
    }

    createPart(type, x, y, z, size, color, flags = ['static'], material = 'plastic') {
        // Wrapper for shapes
        if (type === 'block' || type === 'box') {
            return this.createBlock(x, y, z, size.x, size.y, size.z, color, flags, material);
        }

        let geo;
        if (type === 'sphere') {
            geo = new THREE.SphereGeometry(Math.min(size.x, size.y, size.z) / 2, 16, 16);
        } else if (type === 'cylinder') {
            geo = new THREE.CylinderGeometry(size.x / 2, size.x / 2, size.y, 16);
        } else if (type === 'wedge') {
            // Wedge logic: Box with collapsed vertices
            geo = new THREE.BoxGeometry(size.x, size.y, size.z);
            boxUnwrapUVs(geo); // Apply standard box UVs before distorting
            
            const pos = geo.attributes.position;
            const wHalf = size.x / 2;
            const hHalf = size.y / 2;
            const dHalf = size.z / 2;
            
            // Iterate over vertices and collapse "Front Top" to "Front Bottom"
            // Front face is +z (dHalf). Top is +y (hHalf).
            // We want to collapse (x, +h, +d) -> (x, -h, +d)
            // Or typically Roblox wedge is: Back face vertical, Bottom flat, Hypotenuse slope.
            // If we assume Box is centered.
            // Front face (+z) vertices at Y=+hHalf should become Y=-hHalf
            
            for(let i=0; i<pos.count; i++) {
                const vy = pos.getY(i);
                const vz = pos.getZ(i);
                
                // Check if vertex is on the Front (+Z) and Top (+Y)
                if (vz > 0.1 && vy > 0.1) {
                    pos.setY(i, -hHalf); // Snap down
                }
            }
            pos.needsUpdate = true;
            geo.computeVertexNormals();
        }

        const mat = buildPartMaterials(material, color, false);

        const mesh = new THREE.Mesh(geo, mat);
        mesh.position.set(x, y, z);
        mesh.castShadow = true;
        mesh.receiveShadow = true;

        mesh.userData.serial = {
            type: type,
            w: size.x, h: size.y, d: size.z,
            color: color,
            flags: flags,
            props: { material: material || 'plastic' }
        };
        
        mesh.name = type.charAt(0).toUpperCase() + type.slice(1);
        this.addToWorld(mesh, flags);
        return mesh;
    }

    createBlock(x, y, z, w, h, d, color, types = ['static'], material = 'plastic') {
        const geo = new THREE.BoxGeometry(w, h, d);
        boxUnwrapUVs(geo);

        const mats = buildPartMaterials(material, color, true);
        const mesh = new THREE.Mesh(geo, mats);
        mesh.position.set(x, y, z);
        // Blocks are by far the most common part type, so this is the one that matters most
        // for the new part-lights actually casting/receiving shadows (see World.applyPartLight)
        // - previously only spheres/cylinders/wedges had these flags set, so a light sitting
        // in/near a block wall would shine straight through it with no shadow at all.
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        
        // Save serialization data
        mesh.userData.serial = {
            type: 'block',
            w: w, h: h, d: d,
            color: color,
            flags: types,
            props: { material: material || 'plastic' }
        };

        if (types.includes('spawn')) {
            mesh.name = "SpawnLocation";
            this.addSpawnDecal(mesh);
        } else {
            mesh.name = "Part";
        }

        this.addToWorld(mesh, types);
        return mesh;
    }

    addSpawnDecal(parentMesh) {
         // Decal
         const canvas = document.createElement('canvas');
         canvas.width = 64; canvas.height = 64;
         const ctx = canvas.getContext('2d');
         ctx.fillStyle = '#888'; ctx.fillRect(0,0,64,64);
         ctx.strokeStyle = '#fff'; ctx.lineWidth = 4;
         ctx.beginPath(); ctx.arc(32,32,20,0,Math.PI*2); ctx.stroke();
         const decalTex = new THREE.CanvasTexture(canvas);
         
         const decalGeo = new THREE.PlaneGeometry(4, 4);
         decalGeo.rotateX(-Math.PI/2);
         const decal = new THREE.Mesh(decalGeo, new THREE.MeshBasicMaterial({ map: decalTex, transparent:true }));
         decal.position.y = parentMesh.userData.serial.h / 2 + 0.01;
         parentMesh.add(decal);
    }

    setupBaseplate() {
        // Floor
        const base = this.createBlock(0, -2, 0, 512, 4, 512, 0x242424, ['static']);
        // Ensure the main baseplate shows up as "Baseplate" in explorer/studio
        base.name = 'Baseplate';
        
        // Spawn Location
        this.createBlock(0, 0.5, 0, 6, 1, 6, 0x888888, ['static', 'spawn']);
    }

    getSpawnPoint() {
        if (this.customSpawn) return this.customSpawn.clone().add(new THREE.Vector3(0, 2, 0));
        const spawns = this.items.filter(i => 
            i.userData.serial && i.userData.serial.flags && i.userData.serial.flags.includes('spawn')
        );
        if (spawns.length > 0) {
            // Pick random if multiple
            const s = spawns[Math.floor(Math.random() * spawns.length)];
            // Spawn above the pad
            const h = s.userData.serial.h || 1;
            // World position
            return s.position.clone().add(new THREE.Vector3(0, h/2 + 5, 0));
        }
        return new THREE.Vector3(0, 10, 0);
    }

    setupPlatform() {
        // Platform Config
        const centerSize = 256; // Studs
        const height = 2;      // Studs

        // Materials
        const centerMat = new THREE.MeshStandardMaterial({
            map: surfaceManager.textures.studs,
            color: new THREE.Color(0xffffff), 
            roughness: 0.6, metalness: 0.1
        });
        const inletMat = new THREE.MeshStandardMaterial({
            map: surfaceManager.textures.inlet,
            color: new THREE.Color(0xffffff), 
            roughness: 0.6, metalness: 0.1
        });
        const centerMats = [centerMat, centerMat, centerMat, inletMat, centerMat, centerMat];

        const rimColor = new THREE.Color(0x888888);

        const rimMat = new THREE.MeshStandardMaterial({
            map: surfaceManager.textures.studs,
            color: rimColor, roughness: 0.8
        });
        const rimInletMat = new THREE.MeshStandardMaterial({
            map: surfaceManager.textures.inlet,
            color: rimColor, roughness: 0.8
        });
        const rimMats = [rimMat, rimMat, rimMat, rimInletMat, rimMat, rimMat];

        // 1. Center Mesh
        const centerGeo = new THREE.BoxGeometry(centerSize, height, centerSize);
        boxUnwrapUVs(centerGeo);
        const centerMesh = new THREE.Mesh(centerGeo, centerMats);
        centerMesh.position.set(0, height/2, 0);
        // IMPORTANT: give this floor proper serialization data (previously missing),
        // and mark it as the spawn point. Without this, saving/publishing a map built
        // on top of this default floor would silently drop the floor itself and leave
        // no spawn point, causing the player to fall forever through an empty void
        // when the saved map was reloaded.
        centerMesh.userData.serial = {
            type: 'block',
            w: centerSize, h: height, d: centerSize,
            color: 0xffffff,
            flags: ['static', 'spawn']
        };
        this.addToWorld(centerMesh, ['static', 'spawn']);

        // 2. Rim Meshes Helper
        const addRim = (w, h, d, x, y, z) => {
            const geo = new THREE.BoxGeometry(w, h, d);
            boxUnwrapUVs(geo);
            const mesh = new THREE.Mesh(geo, rimMats);
            mesh.position.set(x, y, z);
            // Also give rims proper serialization data so the full default platform
            // (not just user-added blocks) survives a save/publish/load round trip.
            mesh.userData.serial = {
                type: 'block',
                w: w, h: h, d: d,
                color: 0x888888,
                flags: ['static']
            };
            this.addToWorld(mesh);
        };

        // Rims
        const rl = centerSize + 2;
        addRim(rl, height, 1, 0, height/2, -(centerSize+1)/2);
        addRim(rl, height, 1, 0, height/2, (centerSize+1)/2);
        addRim(1, height, centerSize, -(centerSize+1)/2, height/2, 0);
        addRim(1, height, centerSize, (centerSize+1)/2, height/2, 0);

        // Kill Part
        const kSize = 4;
        this.createBlock(10, 2 + kSize/2, 10, kSize, kSize, kSize, 0xff0000, ['static', 'kill']);

        // --- NEW CONTENT ---

        // House
        const hx = -60;
        const hz = 60;
        // Floor
        this.createBlock(hx, 1, hz, 30, 1, 30, 0x664422);
        // Walls
        this.createBlock(hx - 14, 8, hz, 2, 14, 30, 0xffffcc); // Left
        this.createBlock(hx + 14, 8, hz, 2, 14, 30, 0xffffcc); // Right
        this.createBlock(hx, 8, hz - 14, 26, 14, 2, 0xffffcc); // Back
        // Front (Doorway)
        this.createBlock(hx - 8, 8, hz + 14, 10, 14, 2, 0xffffcc);
        this.createBlock(hx + 8, 8, hz + 14, 10, 14, 2, 0xffffcc);
        this.createBlock(hx, 12, hz + 14, 6, 6, 2, 0xffffcc); // Door header
        // Roof
        const roof = this.createBlock(hx, 16, hz, 34, 2, 34, 0xcc0000);
        roof.rotation.x = 0.1;
        
        // Trampoline
        const tx = 40; const tz = 40;
        this.createBlock(tx, 0.5, tz, 12, 1, 12, 0x111111);
        this.createBlock(tx, 1.5, tz, 10, 1, 10, 0x0000ff, ['static', 'launch']);


        // Teleporter to Mega Platform
        const tp = this.createBlock(-15, 2.1, 0, 6, 0.2, 6, 0x00ff00, ['static', 'teleport']);
        tp.userData = { destination: new THREE.Vector3(1000, 5, 0), name: "Mega Platform" };

        // MEGA PLATFORM (Offset 1000)
        const ox = 1000;
        const oz = 0;

        // Main Floor (200x200)
        this.createBlock(ox, 0, oz, 200, 2, 200, 0x555555);

        // 1. CARS
        const car1 = new Vehicle(this.scene, ox + 20, 5, oz - 20, 0xff0000);
        this.vehicles.push(car1);
        
        const car2 = new Vehicle(this.scene, ox + 30, 5, oz - 20, 0x0055ff);
        this.vehicles.push(car2);

        // 2. CRUSHER
        // Base
        this.createBlock(ox - 40, 1, oz + 40, 20, 2, 20, 0x333333);
        // Crusher Head
        const crusher = this.createBlock(ox - 40, 15, oz + 40, 18, 10, 18, 0x222222, ['static', 'kill']);
        this.animated.push({
            mesh: crusher,
            time: 0,
            update: (dt, obj) => {
                obj.time += dt * 1.5;
                // Move between y=3 and y=25
                obj.mesh.position.y = 14 + Math.sin(obj.time) * 11;
            }
        });

        // 4. RAMP (Using steps for collision stability, as simple box collision is AABB)
        const rx = ox + 50;
        const rz = oz + 50;
        for(let i=0; i<20; i++) {
            // Ramp going up
            this.createBlock(rx, i, rz + i*2, 20, 1, 2, 0x888888);
        }
        // Jump pad at end of ramp
        this.createBlock(rx, 20, rz + 42, 20, 1, 6, 0xff00ff, ['static', 'launch']);

        // 5. SWINGSET
        const sx = ox + 20;
        const sz = oz + 60;
        // Frame
        this.createBlock(sx - 10, 15, sz, 1, 30, 1, 0x4e342e);
        this.createBlock(sx + 10, 15, sz, 1, 30, 1, 0x4e342e);
        this.createBlock(sx, 30, sz, 22, 1, 1, 0x4e342e);
        // Swing Seat
        const seat = this.createBlock(sx, 10, sz, 6, 0.5, 4, 0xff0000);
        this.animated.push({
            mesh: seat,
            time: 0,
            update: (dt, obj) => {
                obj.time += dt * 2.5;
                const angle = Math.sin(obj.time) * 0.8;
                // Pivot is at (sx, 30, sz)
                const len = 20;
                obj.mesh.position.x = sx + Math.sin(angle) * len;
                obj.mesh.position.y = 30 - Math.cos(angle) * len;
                obj.mesh.rotation.z = -angle;
            }
        });

        // 6. FLOAT ERROR TELEPORTER
        // Far out on the platform
        const fpTp = this.createBlock(ox + 90, 1.1, oz + 90, 8, 0.2, 8, 0xff00ff, ['static', 'teleport']);
        fpTp.userData = { destination: new THREE.Vector3(ox, 1000000, oz), name: "Far Lands" };
        
        // Floating Point Platform
        const fpx = ox;
        const fpy = 1000000;
        // Need to add this to world, but createBlock adds to group. 
        // Note: Rendering at 1,000,000 might cause jitter (z-fighting/precision), which is the intended effect!
        const fpGeo = new THREE.BoxGeometry(50, 2, 50);
        boxUnwrapUVs(fpGeo);
        const fpMesh = new THREE.Mesh(fpGeo, new THREE.MeshStandardMaterial({color: 0xaaaaaa, map: surfaceManager.textures.studs}));
        fpMesh.position.set(fpx, fpy - 5, oz);
        this.addToWorld(fpMesh);
    }

    setupObby() {
        // Start
        this.createBlock(0, 0, 0, 14, 1, 14, 0x00cc00);

        // Step 1
        this.createBlock(0, 0, -15, 8, 1, 8, 0xaaaaaa);

        // Step 2
        this.createBlock(0, 2, -25, 6, 1, 6, 0xaaaaaa);

        // Step 3 (Gap)
        this.createBlock(0, 4, -36, 4, 1, 4, 0xaaaaaa);

        // Step 4 (Wall Jump / High)
        this.createBlock(0, 6, -45, 4, 1, 4, 0xaaaaaa);

        // Truss/Beam
        this.createBlock(0, 6, -55, 2, 1, 10, 0x666666);
        
        // Kill obstacle on beam
        this.createBlock(0, 6.75, -55, 2, 0.5, 2, 0xff0000, ['static', 'kill']);

        // End
        this.createBlock(0, 8, -70, 15, 1, 15, 0xffff00);
        // Winner pillar
        this.createBlock(0, 12, -70, 2, 8, 2, 0xffaa00);
        // Finish pad: landing on this triggers level completion
        this.createBlock(0, 14, -70, 6, 1, 6, 0x00ff66, ['static', 'finish']);
    }

    // Simple Geometry Dash-style level: players continuously move forward and must hop gaps and avoid spikes.
    setupGeometryDash() {
        // Set a simple background music for this map if desired
        this.bgm = './minecraftmusic.mp3'; // reuse bundled music or replace with a Geometry Dash-like track

        // Build a long horizontal course with repeating obstacles
        const laneY = 1; // ground Y
        const startX = -10;
        const segmentLength = 12;
        const totalSegments = 40;
        const groundHeight = 1;

        // Start platform
        this.createBlock(startX, laneY, 0, 20, groundHeight, 12, 0x222233, ['static', 'spawn']);

        // Progressive speed/spacing obstacles
        for (let i = 0; i < totalSegments; i++) {
            const x = startX + 20 + i * segmentLength;
            // Alternating gaps and spikes
            if (i % 5 === 2) {
                // Big gap: leave empty space and place small landing pads
                // left landing pad
                this.createBlock(x - 5, laneY, 0, 6, groundHeight, 12, 0x8888ff, ['static']);
                // right landing pad
                this.createBlock(x + 5, laneY, 0, 6, groundHeight, 12, 0x8888ff, ['static']);
            } else {
                // Continuous ground
                this.createBlock(x, laneY, 0, segmentLength, groundHeight, 12, 0x333333, ['static']);
            }

            // Add spike obstacles occasionally on ground center
            if (i % 3 === 0) {
                // Spike is a small tall thin block colored red and flagged as kill
                this.createBlock(x, laneY + 1.5, 0, 1, 3, 4, 0xff2222, ['static', 'kill']);
            }

            // Add moving small hurdles (animated)
            if (i % 7 === 5) {
                const hurdle = this.createBlock(x, laneY + 1.0, 0, 2, 2, 6, 0xff8800, ['static']);
                // animate up/down to simulate timing hazard
                this.animated.push({
                    mesh: hurdle,
                    time: Math.random() * 10,
                    update: (dt, obj) => {
                        obj.time += dt * 2.0;
                        obj.mesh.position.y = laneY + 1.0 + Math.sin(obj.time) * 1.2;
                    }
                });
            }

            // Occasional bounce pads to keep gameplay fun
            if (i % 11 === 0) {
                const pad = this.createBlock(x + 6, laneY + 0.1, 0, 6, 0.2, 12, 0x00ffcc, ['static', 'launch']);
            }
        }

        // Finish platform
        const finishX = startX + 20 + totalSegments * segmentLength + 20;
        this.createBlock(finishX, laneY, 0, 20, groundHeight, 12, 0x00ff66, ['static', 'finish']);

        // Add a simple elevated visual background platform for parallax
        for (let i = 0; i < 8; i++) {
            const bx = startX + i * 60;
            this.createBlock(bx, laneY + 20 + (i % 2) * 8, -40, 40, 1, 200, 0x112244, ['static']);
        }
    }

    // NEW: Amazing Digital Circus map
    setupCircus() {
        // Main circus floor (circular ring)
        const ringRadius = 60;
        const ringThickness = 12;
        // Create a large flat ring by adding several blocks approximating a ring
        for (let a = 0; a < 360; a += 15) {
            const rad = THREE.MathUtils.degToRad(a);
            const x = Math.cos(rad) * (ringRadius);
            const z = Math.sin(rad) * (ringRadius);
            // Use long thin blocks arranged around circle
            const w = 6;
            const h = 1.5;
            const d = 16;
            const bx = x;
            const bz = z;
            const block = this.createBlock(bx, 0.5, bz, w, h, d, 0xffcc77, ['static']);
            block.rotation.y = -rad;
        }

        // Center stage
        this.createBlock(0, 1.5, 0, 18, 1.5, 18, 0xff4444, ['static', 'spawn']);
        // Big Tent Poles (decor)
        this.createBlock(-24, 8, -24, 2, 16, 2, 0x882222, ['static']);
        this.createBlock(24, 8, -24, 2, 16, 2, 0x882222, ['static']);
        this.createBlock(-24, 8, 24, 2, 16, 2, 0x882222, ['static']);
        this.createBlock(24, 8, 24, 2, 16, 2, 0x882222, ['static']);

        // Colorful banners around ring
        for (let i = 0; i < 12; i++) {
            const ang = (i / 12) * Math.PI * 2;
            const x = Math.cos(ang) * (ringRadius - 6);
            const z = Math.sin(ang) * (ringRadius - 6);
            const banner = this.createBlock(x, 6, z, 2, 6, 0.5, 0x66ccff, ['static']);
            banner.rotation.y = ang + Math.PI / 8;
        }

        // Trampoline acts (bouncy pads)
        this.createBlock(-12, 1.0, 12, 8, 1, 8, 0x00ccff, ['static', 'launch']);
        this.createBlock(12, 1.0, -12, 8, 1, 8, 0x00ccff, ['static', 'launch']);

        // Tightrope challenge: sequence of narrow planks above ground
        for (let i = 0; i < 12; i++) {
            const px = -40 + i * 6;
            const pz = 0;
            const plank = this.createBlock(px, 6 + (i % 2) * 0.5, pz, 5, 0.5, 1.2, 0x443322, ['static']);
            // Slight rotation for wobble aesthetic
            plank.rotation.z = Math.sin(i * 0.5) * 0.06;
        }

        // Clown bumper area: soft moving bumpers (represented as static colored parts here)
        const bumperAreaX = 40;
        const bumperAreaZ = 20;
        for (let i = 0; i < 6; i++) {
            const bx = bumperAreaX + (i % 3) * 6;
            const bz = bumperAreaZ + Math.floor(i / 3) * 6;
            this.createBlock(bx, 1.2, bz, 4, 2.4, 4, 0xff66ff, ['static']);
        }

        // Carousel: circular platform with decorative center pole
        const cx = -40;
        const cz = -40;
        this.createBlock(cx, 1.0, cz, 14, 1.0, 14, 0x3333aa, ['static']);
        this.createBlock(cx, 4.5, cz, 1, 8, 1, 0xffff00, ['static']);

        // Funhouse mirrors (teleporters) that send you to random area of circus
        for (let i = 0; i < 3; i++) {
            const tx = Math.cos(i * 2.0) * 28;
            const tz = Math.sin(i * 2.0) * 28;
            const tp = this.createBlock(tx, 0.6, tz, 4, 0.2, 4, 0x00ff88, ['static', 'teleport']);
            // teleport destinations scatter inside ring
            const destX = (Math.random() - 0.5) * (ringRadius - 20);
            const destZ = (Math.random() - 0.5) * (ringRadius - 20);
            tp.userData = { destination: new THREE.Vector3(destX, 5, destZ), name: "Funhouse Warp" };
        }

        // Spotlights: decorative light posts (non-collidable)
        for (let i = 0; i < 6; i++) {
            const ang = i / 6 * Math.PI * 2;
            const lx = Math.cos(ang) * (ringRadius - 10);
            const lz = Math.sin(ang) * (ringRadius - 10);
            const pole = this.createBlock(lx, 8, lz, 1, 16, 1, 0x222222, ['static']);
            // Add a small glowing platform on top (visual only)
            const glow = new THREE.Mesh(new THREE.BoxGeometry(2, 0.2, 2), new THREE.MeshBasicMaterial({ color: 0xffffaa, emissive: 0xffffaa }));
            glow.position.set(lx, 16.2, lz);
            this.mapGroup.add(glow);
        }

        // Prize podium (finish area) - winning platform near center
        this.createBlock(8, 2, 8, 6, 2, 6, 0xffee66, ['static', 'finish']);
    }

    // Simple Minecraft-like map: lime green baseplate and blocky trees
    setupMinecraft() {
        // Lime green baseplate (large, thin)
        const baseSize = 400;
        const baseHeight = 2;
        // Use a bright lime green color typical of Minecraft grass
        const limeGreen = 0x7CFC00; // LawnGreen
        const base = this.createBlock(0, -1, 0, baseSize, baseHeight, baseSize, limeGreen, ['static']);
        base.name = 'Minecraft Baseplate';

        // Create a grid of simple blocky trees
        // Tree parameters (blocky, stacked cubes)
        const treeSpacing = 16;
        const start = -120;
        const end = 120;
        for (let x = start; x <= end; x += treeSpacing) {
            for (let z = start; z <= end; z += treeSpacing) {
                // Random chance to spawn tree to make it sparse
                if (Math.random() < 0.25) {
                    // Trunk (stack of 2 brown blocks)
                    const trunkColor = 0x8B5A2B;
                    this.createBlock(x, 0.5, z, 2, 2, 2, trunkColor, ['static']);
                    this.createBlock(x, 2.5, z, 2, 2, 2, trunkColor, ['static']);
                    // Leaves: 3x3 cube of green blocks atop trunk
                    const leafColor = 0x228B22;
                    for (let lx = -1; lx <= 1; lx++) {
                        for (let lz = -1; lz <= 1; lz++) {
                            for (let ly = 0; ly <= 2; ly++) {
                                // center leaves sit on top of trunk at y=4.5
                                const px = x + lx * 2;
                                const pz = z + lz * 2;
                                const py = 4.5 + ly * 2;
                                // Slight randomness to avoid perfect cubes everywhere
                                const jitter = (Math.random() - 0.5) * 0.2;
                                const leaf = this.createBlock(px + jitter, py + jitter, pz + jitter, 2, 2, 2, leafColor, ['static']);
                                // Occasionally hollow center
                                if (Math.random() < 0.06) {
                                    leaf.userData.decor = 'hollow';
                                }
                            }
                        }
                    }
                }
            }
        }

        // Spawn pad in center
        this.createBlock(0, 1.5, 0, 6, 1, 6, 0x00ff00, ['static', 'spawn']);
    }

    setupSpace() {
        // Baseplate
        this.createBlock(0, 0, 0, 80, 2, 80, 0x333333);

        // Launcher
        this.createBlock(0, 1.25, 0, 8, 0.5, 8, 0xff00ff, ['static', 'launch']);

        // High Platform
        this.createBlock(0, 400, 0, 40, 1, 40, 0xffffff);
        this.createBlock(0, 405, 0, 4, 8, 4, 0xffff00);
    }

    update(dt) {
        this.animated.forEach(anim => anim.update(dt, anim));
        this.vehicles.forEach(v => v.update(dt, this.collidables));
        // Sweep out wrecks whose debris has finished fading (see Vehicle.updateDebris).
        if (this.vehicles.some(v => v.dead)) {
            this.vehicles = this.vehicles.filter(v => !v.dead);
        }
    }
}