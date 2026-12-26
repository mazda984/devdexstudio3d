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

/**
 * @param {ArrayBuffer} buffer original GLB/GLTF bytes
 * @param {{maxTris?:number, maxTexture?:number, quality?:number, onStatus?:(s:string)=>void}} opts
 * @returns {Promise<{buffer:ArrayBuffer, before:number, after:number, trisBefore:number, trisAfter:number}>}
 */
export async function optimizeModel(buffer, opts = {}) {
    const maxTris = opts.maxTris || 2500;
    const maxTexture = opts.maxTexture || 128;
    const quality = opts.quality || 0.55;
    const say = opts.onStatus || (() => {});
    const before = buffer.byteLength;

    try {
        say('Loading model...');
        const gltf = await loadGLB(buffer);
        const root = gltf.scene || gltf.scenes[0];

        const meshes = [];
        root.traverse(o => { if (o.isMesh && o.geometry) meshes.push(o); });

        // ---- pass 1: clean attributes and count triangles
        let trisBefore = 0;
        for (const m of meshes) {
            const g = m.geometry;
            ['tangent', 'uv1', 'uv2', 'uv3'].forEach(n => { if (g.getAttribute(n)) g.deleteAttribute(n); });
            if (m.material && m.material.map && g.getAttribute('color')) g.deleteAttribute('color');
            trisBefore += (g.index ? g.index.count : g.getAttribute('position').count) / 3;
        }

        // ---- pass 2: decimate to the triangle budget
        const ratio = Math.min(1, maxTris / Math.max(1, trisBefore));
        if (ratio < 1) {
            say(`Reducing polygons (${Math.round(trisBefore)} -> ~${maxTris})...`);
            const simplifier = new SimplifyModifier();
            for (const m of meshes) {
                if (m.isSkinnedMesh) continue; // skinned geometry can't be decimated safely
                try {
                    let g = m.geometry;
                    g = mergeVertices(g, 1e-4);
                    const verts = g.getAttribute('position').count;
                    const remove = Math.floor(verts * (1 - ratio));
                    if (remove > 0 && verts - remove >= 12) {
                        const simple = simplifier.modify(g, remove);
                        simple.computeBoundingBox();
                        m.geometry = simple;
                    } else {
                        m.geometry = g;
                    }
                } catch (e) { console.warn('Simplify skipped for a mesh:', e); }
                // let the browser breathe between meshes
                await new Promise(r => setTimeout(r, 0));
            }
        }

        // ---- pass 3: textures - keep only base colour, shrink it
        say('Shrinking textures...');
        const cache = new Map();
        for (const m of meshes) {
            const mats = Array.isArray(m.material) ? m.material : [m.material];
            for (const mat of mats) {
                if (!mat) continue;
                ['normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'bumpMap', 'displacementMap', 'alphaMap', 'lightMap'].forEach(k => { if (mat[k]) mat[k] = null; });
                if (mat.map) {
                    if (!cache.has(mat.map)) cache.set(mat.map, await shrinkTexture(mat.map, maxTexture, quality));
                    const small = cache.get(mat.map);
                    if (small) mat.map = small;
                }
                if (mat.metalness !== undefined) mat.metalness = 0;
                if (mat.roughness !== undefined) mat.roughness = 0.9;
                mat.needsUpdate = true;
            }
        }

        let trisAfter = 0;
        meshes.forEach(m => {
            const g = m.geometry;
            trisAfter += (g.index ? g.index.count : g.getAttribute('position').count) / 3;
        });

        say('Packing model...');
        const out = await exportGLB(root);
        if (out instanceof ArrayBuffer && out.byteLength < before) {
            return { buffer: out, before, after: out.byteLength, trisBefore: Math.round(trisBefore), trisAfter: Math.round(trisAfter) };
        }
    } catch (e) {
        console.warn('Model optimisation failed, using the original file:', e);
    }
    return { buffer, before, after: before, trisBefore: 0, trisAfter: 0 };
}
