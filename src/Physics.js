// Physics.js - rigid-body-ish simulation for unanchored ("Anchored = false") parts.
//
// Replaces the old per-frame "snap back up to the ground" logic, whose ground-ray distance only
// matched parts thinner than ~0.6 units: anything taller sank into the floor every frame and got
// popped back out, which showed up as parts bouncing up and down forever instead of resting.
//
// What this does (Roblox-style):
//  * linear velocity + gravity, resting contact with the real top surface of whatever is below
//  * ANGULAR velocity: boxes tumble when shoved/dropped and settle flat onto a face; spheres roll
//    without slipping (velocity -> spin), so kicking a ball makes it spin as it travels
//  * wall collisions with bounce (spheres bounce more than boxes) and a spin kick on impact
//  * sleeping: a part that has come to rest stops simulating until something disturbs it
import * as THREE from 'three';

export const GRAVITY = -100;
const MAX_FALL = -120;

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _ray = new THREE.Raycaster();
const _down = new THREE.Vector3(0, -1, 0);
const _normalMat = new THREE.Matrix3();

// ------------------------------------------------------------------ shape

export function getShape(part) {
    const s = part.scale;
    const key = s.x + '|' + s.y + '|' + s.z;
    let sh = part.userData._shape;
    if (sh && sh.key === key) return sh;

    sh = { key, type: 'box', r: 0.5, hx: 0.5, hy: 0.5, hz: 0.5 };
    const g = part.geometry;
    if (g && g.type === 'SphereGeometry' && g.parameters) {
        sh.type = 'sphere';
        sh.r = g.parameters.radius * Math.max(s.x, s.y, s.z);
        sh.hx = sh.hy = sh.hz = sh.r;
    } else if (g) {
        if (!g.boundingBox) g.computeBoundingBox();
        const size = g.boundingBox.getSize(new THREE.Vector3());
        sh.hx = Math.max(0.05, size.x * s.x / 2);
        sh.hy = Math.max(0.05, size.y * s.y / 2);
        sh.hz = Math.max(0.05, size.z * s.z / 2);
    } else {
        // Group / imported model: measure its bounds with no rotation applied.
        const saved = part.quaternion.clone();
        part.quaternion.identity();
        part.updateMatrixWorld(true);
        const size = new THREE.Box3().setFromObject(part).getSize(new THREE.Vector3());
        part.quaternion.copy(saved);
        part.updateMatrixWorld(true);
        sh.hx = Math.max(0.05, size.x / 2);
        sh.hy = Math.max(0.05, size.y / 2);
        sh.hz = Math.max(0.05, size.z / 2);
    }
    part.userData._shape = sh;
    return sh;
}

// Half-extents of the (possibly rotated) box along the WORLD axes.
function worldHalf(part, sh, out) {
    if (sh.type === 'sphere') return out.set(sh.r, sh.r, sh.r);
    _m.makeRotationFromQuaternion(part.quaternion);
    const e = _m.elements; // column-major
    out.x = Math.abs(e[0]) * sh.hx + Math.abs(e[4]) * sh.hy + Math.abs(e[8]) * sh.hz;
    out.y = Math.abs(e[1]) * sh.hx + Math.abs(e[5]) * sh.hy + Math.abs(e[9]) * sh.hz;
    out.z = Math.abs(e[2]) * sh.hx + Math.abs(e[6]) * sh.hy + Math.abs(e[10]) * sh.hz;
    return out;
}

function isSelf(obj, part) {
    for (let o = obj; o; o = o.parent) if (o === part) return true;
    return false;
}

// Highest walkable surface under the part (null if nothing below).
function sampleGround(part, collidables, half, prevY) {
    const ox = part.position.x, oz = part.position.z;
    const oy = prevY + half.y * 0.5;
    const offs = [[0, 0], [half.x * 0.7, half.z * 0.7], [-half.x * 0.7, half.z * 0.7], [half.x * 0.7, -half.z * 0.7], [-half.x * 0.7, -half.z * 0.7]];
    let best = null;
    for (const [dx, dz] of offs) {
        _ray.set(_v.set(ox + dx, oy, oz + dz), _down);
        const hits = _ray.intersectObjects(collidables, true);
        for (const h of hits) {
            if (isSelf(h.object, part)) continue;
            if (h.face) {
                _normalMat.getNormalMatrix(h.object.matrixWorld);
                if (_v2.copy(h.face.normal).applyMatrix3(_normalMat).normalize().y < 0.2) continue; // underside
            }
            if (best === null || h.point.y > best) best = h.point.y;
            break;
        }
    }
    return best;
}

// ------------------------------------------------------------------ public API

// Gives a part a shove from a player/pusher standing at (px,pz). Adds linear velocity and, for
// boxes, a tipping torque (pushing high on a block tips it over), then wakes the part.
export function push(part, nx, nz, accel, dt, contactHeight = 0) {
    const u = part.userData;
    const sh = getShape(part);
    u.asleep = false;
    u.velocityX = (u.velocityX || 0) + nx * accel * dt;
    u.velocityZ = (u.velocityZ || 0) + nz * accel * dt;
    const sp = Math.hypot(u.velocityX, u.velocityZ);
    if (sp > 22) { u.velocityX *= 22 / sp; u.velocityZ *= 22 / sp; }
    if (sh.type === 'box') {
        const J = accel * dt;
        const k = 0.15 / Math.max(0.25, Math.max(sh.hx, sh.hy, sh.hz) ** 2);
        // torque = r x J with r = (contact offset, height above centre)
        u.angX = (u.angX || 0) + contactHeight * (nz * J) * k;
        u.angZ = (u.angZ || 0) - contactHeight * (nx * J) * k;
    }
}

// Applies an instantaneous impulse (explosions etc.) with matching spin.
export function impulse(part, vx, vy, vz, spin = 1) {
    const u = part.userData;
    u.asleep = false;
    u.velocityX = (u.velocityX || 0) + vx;
    u.velocityY = (u.velocityY || 0) + vy;
    u.velocityZ = (u.velocityZ || 0) + vz;
    u.angX = (u.angX || 0) + (Math.random() - 0.5) * 8 * spin;
    u.angY = (u.angY || 0) + (Math.random() - 0.5) * 8 * spin;
    u.angZ = (u.angZ || 0) + (Math.random() - 0.5) * 8 * spin;
}

// Advances one part by dt. `collidables` is world.collidables (may contain the part itself).
export function stepPart(part, dt, collidables) {
    const u = part.userData;
    if (u.velocityX === undefined) u.velocityX = 0;
    if (u.velocityY === undefined) u.velocityY = 0;
    if (u.velocityZ === undefined) u.velocityZ = 0;
    if (u.angX === undefined) { u.angX = 0; u.angY = 0; u.angZ = 0; }

    const sh = getShape(part);
    const wh = worldHalf(part, sh, new THREE.Vector3());

    if (u.asleep) {
        const moving = Math.abs(u.velocityX) + Math.abs(u.velocityY) + Math.abs(u.velocityZ) + Math.abs(u.angX) + Math.abs(u.angY) + Math.abs(u.angZ) > 0.05;
        u._sleepCheck = (u._sleepCheck || 0) + dt;
        if (!moving) {
            // Every half-second make sure the floor we rest on still exists (it may have been hidden).
            if (u._sleepCheck > 0.5) {
                u._sleepCheck = 0;
                const g = sampleGround(part, collidables, wh, part.position.y);
                if (g === null || part.position.y - wh.y > g + 0.08) u.asleep = false;
            }
            if (u.asleep) return;
        } else u.asleep = false;
    }

    dt = Math.min(dt, 1 / 30);
    const prevY = part.position.y;

    // ---- integrate linear motion
    u.velocityY = Math.max(MAX_FALL, u.velocityY + GRAVITY * dt);
    const horizSpeedBefore = Math.hypot(u.velocityX, u.velocityZ);

    // ---- wall collision (ray along horizontal velocity)
    if (horizSpeedBefore > 0.2) {
        const dx = u.velocityX / horizSpeedBefore, dz = u.velocityZ / horizSpeedBefore;
        const extent = wh.x * Math.abs(dx) + wh.z * Math.abs(dz);
        const travel = horizSpeedBefore * dt;
        _ray.set(_v.set(part.position.x, part.position.y, part.position.z), _v2.set(dx, 0, dz));
        _ray.far = extent + travel + 0.02;
        const hits = _ray.intersectObjects(collidables, true);
        _ray.far = Infinity;
        for (const h of hits) {
            if (isSelf(h.object, part)) continue;
            let n = null;
            if (h.face) {
                _normalMat.getNormalMatrix(h.object.matrixWorld);
                n = h.face.normal.clone().applyMatrix3(_normalMat).normalize();
                if (n.y > 0.7 || n.y < -0.7) continue; // floor/ceiling, handled elsewhere
            }
            // pull back to the wall surface and bounce
            const pen = extent - h.distance;
            if (pen > -travel) {
                part.position.x -= dx * Math.max(0, pen + 0.005);
                part.position.z -= dz * Math.max(0, pen + 0.005);
            }
            if (n) {
                n.y = 0; n.normalize();
                const vn = u.velocityX * n.x + u.velocityZ * n.z;
                if (vn < 0) {
                    const rest = sh.type === 'sphere' ? 0.6 : 0.25;
                    u.velocityX -= (1 + rest) * vn * n.x;
                    u.velocityZ -= (1 + rest) * vn * n.z;
                    if (sh.type === 'box') {
                        const k = Math.min(3, -vn * 0.12);
                        u.angX += (Math.random() - 0.5) * k; u.angZ += (Math.random() - 0.5) * k; u.angY += (Math.random() - 0.5) * k;
                    }
                }
            } else { u.velocityX *= -0.3; u.velocityZ *= -0.3; }
            break;
        }
    }

    part.position.x += u.velocityX * dt;
    part.position.y += u.velocityY * dt;
    part.position.z += u.velocityZ * dt;

    // ---- integrate rotation
    const angMag = Math.hypot(u.angX, u.angY, u.angZ);
    if (angMag > 1e-4) {
        _v2.set(u.angX, u.angY, u.angZ).multiplyScalar(1 / angMag);
        _q.setFromAxisAngle(_v2, angMag * dt);
        part.quaternion.premultiply(_q).normalize();
    }
    worldHalf(part, sh, wh);

    // ---- ground contact
    let onGround = false;
    const groundY = sampleGround(part, collidables, wh, prevY);
    if (groundY !== null && part.position.y - wh.y <= groundY + 0.02 && u.velocityY <= 0.5) {
        part.position.y = groundY + wh.y;
        onGround = true;
        const restitution = sh.type === 'sphere' ? 0.55 : 0.12;
        if (u.velocityY < -7) {
            const impact = -u.velocityY;
            u.velocityY = impact * restitution;
            if (sh.type === 'box') {
                const k = Math.min(4, impact * 0.04);
                u.angX += (Math.random() - 0.5) * k; u.angZ += (Math.random() - 0.5) * k;
            }
        } else u.velocityY = 0;
    }

    // ---- friction / damping / rolling / settling
    if (onGround) {
        const fr = sh.type === 'sphere' ? 0.5 : 8;
        const f = Math.exp(-fr * dt);
        u.velocityX *= f; u.velocityZ *= f;

        if (sh.type === 'sphere') {
            // rolling without slipping: omega = up x v / r
            const k = Math.min(1, 15 * dt);
            u.angX += ((u.velocityZ / sh.r) - u.angX) * k;
            u.angY *= Math.exp(-3 * dt);
            u.angZ += ((-u.velocityX / sh.r) - u.angZ) * k;
        } else {
            const d = Math.exp(-6 * dt);
            u.angX *= d; u.angY *= Math.exp(-3 * dt); u.angZ *= d;
            // settle flat onto the nearest face once it has stopped tumbling hard
            if (Math.hypot(u.angX, u.angZ) < 1.6) {
                _m.makeRotationFromQuaternion(part.quaternion);
                const e = _m.elements;
                let k = 0, best = -1;
                for (let i = 0; i < 3; i++) { const yy = Math.abs(e[i * 4 + 1]); if (yy > best) { best = yy; k = i; } }
                const sgn = e[k * 4 + 1] >= 0 ? 1 : -1;
                _v2.set(e[k * 4] * sgn, e[k * 4 + 1] * sgn, e[k * 4 + 2] * sgn);
                _q2.setFromUnitVectors(_v2, _up);
                if (_q2.w < 0.99999) {
                    _q.identity().slerp(_q2, Math.min(1, 10 * dt));
                    part.quaternion.premultiply(_q).normalize();
                }
            }
        }
    } else {
        const d = Math.exp(-0.25 * dt);
        u.angX *= d; u.angY *= d; u.angZ *= d;
        const a = Math.exp(-0.05 * dt);
        u.velocityX *= a; u.velocityZ *= a;
    }

    // ---- sleep when completely at rest
    const lin = Math.abs(u.velocityX) + Math.abs(u.velocityY) + Math.abs(u.velocityZ);
    const ang = Math.abs(u.angX) + Math.abs(u.angY) + Math.abs(u.angZ);
    if (onGround && lin < 0.06 && ang < 0.06) {
        u._rest = (u._rest || 0) + dt;
        if (u._rest > 0.4) { u.asleep = true; u.velocityX = u.velocityY = u.velocityZ = 0; u.angX = u.angY = u.angZ = 0; u._sleepCheck = 0; }
    } else u._rest = 0;

    u.grounded = onGround;
}
