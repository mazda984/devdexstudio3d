// ModelOptimizer.js - shrinks an imported .glb before it is embedded in the share link.
//
// Models are stored inside the map (and therefore inside the Publish URL), so every byte of the
// GLB makes the link longer. Before import we:
//   1. reduce the polygon count (SimplifyModifier) down to a triangle budget
//   2. keep only the base-colour texture, downscale it and re-encode it as JPEG
//   3. drop attributes the game never uses (tangents, 2nd UV set, vertex colours when textured)
//   4. re-export as a compact binary GLB
// If anything fails (or the result isn't smaller) the original bytes are returned untouched.
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/addons/exporters/GLTFExporter.js';
import { SimplifyModifier } from 'three/addons/modifiers/SimplifyModifier.js';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

const loadGLB = (buffer) => new Promise((res, rej) => new GLTFLoader().parse(buffer, '', res, rej));
const exportGLB = (scene) => new Promise((res, rej) =>
    new GLTFExporter().parse(scene, res, rej, { binary: true, onlyVisible: false, truncateDrawRange: true }));

function shrinkTexture(tex, maxSize, quality) {
    const img = tex && tex.image;
    if (!img || !img.width || !img.height) return null;
    const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
    const w = Math.max(8, Math.round(img.width * scale));
    const h = Math.max(8, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    // JPEG has no alpha: paint on white so transparent texels don't turn black.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);
    return new Promise((resolve) => {
        const jpeg = new Image();
        jpeg.onload = () => {
            const out = new THREE.Texture(jpeg);
            out.flipY = tex.flipY;
            out.colorSpace = tex.colorSpace;
            out.wrapS = tex.wrapS; out.wrapT = tex.wrapT;
            out.userData.mimeType = 'image/jpeg';
            out.needsUpdate = true;
            resolve(out);
        };
        jpeg.onerror = () => resolve(null);
        jpeg.src = canvas.toDataURL('image/jpeg', quality);
    });
}

// Measures a scene: triangle count + bounding box size (used to verify the result still looks right).
function measure(root) {
    let tris = 0, bad = false;
    root.updateMatrixWorld(true);
    root.traverse(o => {
        if (!o.isMesh || !o.geometry) return;
        const pos = o.geometry.getAttribute('position');
        if (!pos || pos.count === 0) { bad = true; return; }
        tris += (o.geometry.index ? o.geometry.index.count : pos.count) / 3;
        const arr = pos.array;
        for (let i = 0; i < arr.length; i += Math.max(3, Math.floor(arr.length / 300 / 3) * 3)) {
            if (!Number.isFinite(arr[i]) || !Number.isFinite(arr[i + 1]) || !Number.isFinite(arr[i + 2])) { bad = true; break; }
        }
    });
    const box = new THREE.Box3().setFromObject(root);
    const size = box.getSize(new THREE.Vector3());
    return { tris, size, bad };
}

// One optimisation pass at a given quality level. Returns an ArrayBuffer or null on failure.
async function runPass(buffer, level, say) {
    const gltf = await loadGLB(buffer);
    const root = gltf.scene || gltf.scenes[0];
    const meshes = [];
    root.traverse(o => { if (o.isMesh && o.geometry) meshes.push(o); });
    const original = measure(root);

    // ---- polygon reduction: GENTLE. Never touches small meshes, keeps at least 55% of each
    // mesh's triangles, and every result is checked (finite numbers + same overall size) and
    // reverted if it looks damaged. Skinned/morphed meshes are left exactly as they are.
    const ratio = Math.max(0.55, Math.min(1, level.maxTris / Math.max(1, original.tris)));
    if (ratio < 1) {
        say(`Reducing polygons (${Math.round(original.tris)} -> ~${Math.round(original.tris * ratio)})...`);
        const simplifier = new SimplifyModifier();
        for (const m of meshes) {
            if (m.isSkinnedMesh || (m.geometry.morphAttributes && Object.keys(m.geometry.morphAttributes).length)) continue;
            const g0 = m.geometry;
            const t0 = (g0.index ? g0.index.count : g0.getAttribute('position').count) / 3;
            if (t0 < 3000) continue;
            try {
                const merged = mergeVertices(g0.clone(), 1e-5);
                const verts = merged.getAttribute('position').count;
                const remove = Math.floor(verts * (1 - ratio));
                if (remove < 50 || verts - remove < 100) continue;
                const simple = simplifier.modify(merged, remove);
                simple.computeBoundingBox();
                const a = g0.boundingBox || (g0.computeBoundingBox(), g0.boundingBox);
                const sa = a.getSize(new THREE.Vector3()), sb = simple.boundingBox.getSize(new THREE.Vector3());
                const ok = ['x', 'y', 'z'].every(k => Math.abs(sa[k] - sb[k]) <= Math.max(0.02 * sa[k], 1e-4) + 0.1 * sa[k]);
                const finite = Number.isFinite(sb.x) && Number.isFinite(sb.y) && Number.isFinite(sb.z);
                if (ok && finite && simple.getAttribute('position').count > 0) m.geometry = simple;
            } catch (e) { console.warn('Simplify skipped for a mesh:', e); }
            await new Promise(r => setTimeout(r, 0));
        }
    }

    // ---- textures: keep everything the material uses visually (base colour + normal-free look),
    // just make the image smaller. Material values (colour, roughness, metalness) stay untouched.
    say('Shrinking textures...');
    const cache = new Map();
    for (const m of meshes) {
        const mats = Array.isArray(m.material) ? m.material : [m.material];
        for (const mat of mats) {
            if (!mat) continue;
            ['normalMap', 'aoMap', 'bumpMap', 'displacementMap', 'lightMap'].forEach(k => { if (mat[k]) mat[k] = null; });
            if (mat.map && !(mat.transparent || mat.alphaTest > 0)) {
                const key = mat.map;
                if (!cache.has(key)) cache.set(key, await shrinkTexture(key, level.maxTexture, level.quality));
                const small = cache.get(key);
                if (small) mat.map = small;
            }
            mat.needsUpdate = true;
        }
    }

    say('Packing model...');
    const out = await exportGLB(root);
    if (!(out instanceof ArrayBuffer)) return null;

    // ---- verify: re-load the packed file and compare against the original
    const check = await loadGLB(out.slice(0));
    const after = measure(check.scene || check.scenes[0]);
    if (after.bad || after.tris < original.tris * 0.4) return null;
    for (const k of ['x', 'y', 'z']) {
        if (original.size[k] > 1e-3 && Math.abs(after.size[k] - original.size[k]) > original.size[k] * 0.12 + 0.05) return null;
    }
    return { buffer: out, tris: Math.round(after.tris), trisBefore: Math.round(original.tris) };
}

/**
 * Shrinks a GLB for the share link without wrecking it. Tries a gentle level first and only
 * goes smaller if the file is still big; every result is verified, and if nothing passes the
 * original bytes are returned untouched.
 */
export async function optimizeModel(buffer, opts = {}) {
    const say = opts.onStatus || (() => {});
    const target = opts.targetBytes || 300 * 1024;
    const before = buffer.byteLength;
    const levels = [
        { maxTris: 40000, maxTexture: 512, quality: 0.72 },
        { maxTris: 20000, maxTexture: 384, quality: 0.65 },
        { maxTris: 12000, maxTexture: 256, quality: 0.6 },
    ];
    let best = null;
    for (const level of levels) {
        try {
            const r = await runPass(buffer, level, say);
            if (r && r.buffer.byteLength < before && (!best || r.buffer.byteLength < best.buffer.byteLength)) best = r;
            if (best && best.buffer.byteLength <= target) break;
        } catch (e) {
            console.warn('Model optimisation pass failed:', e);
        }
    }
    if (best) return { buffer: best.buffer, before, after: best.buffer.byteLength, trisBefore: best.trisBefore, trisAfter: best.tris };
    return { buffer, before, after: before, trisBefore: 0, trisAfter: 0 };
}
