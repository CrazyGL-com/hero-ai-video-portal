import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroReady, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   AI Video Generation Portal — "text becomes video."

   Concept
     A crisp DOM prompt card floats on one side. From its inner edge, a
     current of energy particles streams across the hero along a curved
     path toward a glowing portal ring on the other side. Inside the
     portal disc the generated media (image or video) materializes with a
     shimmer + dissolve reveal — particles spill out of the ring as the
     image "develops." It reads as a generative pipeline: prompt → energy
     → output.

   Why a single fullscreen fragment shader (raw WebGL2, no Three.js)
     The whole scene is 2D screen-space compositing — a portal disc, an
     annular ring, a particle stream, a media texture masked into a circle,
     plus glow/atmosphere. None of it needs a 3D camera or geometry, so a
     single fullscreen-triangle fragment shader is the lightest faithful
     tool. The prompt CARD is real DOM (so the prompt string stays crisp +
     editable); the shader is told where the card's emission point sits so
     the particle stream launches from the card edge.

   Physics / techniques (cited inline in the shader)
     - Portal ring  : annulus SDF (|len(p)-R| - w). The swirling interior
       energy is angular-banded FBM advected in time (a vortex), brightest
       at the rim — a 2D analog of an accretion glow. Fresnel-like rim term
       = pow(1 - innerFalloff, k) for the bright lip.
     - Particle stream: analytic. Particles ride a quadratic Bézier from the
       card emission point to the portal center. We do NOT splat sprites;
       instead each fragment finds its glow contribution from a fixed set of
       particles whose parameter t advances in time (looping), each a tight
       Gaussian. Allocate-once: the particle phases are derived from a hash
       of the index, no per-frame CPU work. Particles fade in near the card
       and fade out as they enter the ring (near-plane analog: alpha → 0 at
       both ends so none "pop").
     - Media reveal : the media texture is sampled cover-fit inside the
       portal disc, masked by a dissolve front (a moving radial threshold
       against multi-octave noise) so the image "develops" from center out,
       with a shimmer band riding the dissolve edge. Even a still image
       looks alive — the dissolve loops subtly and a caustic shimmer drifts
       across the surface.
     - Grain       : multi-step integer-hash (PCG-ish), NOT fract(sin).

   Coordinate spaces in JS + shader (kept identical to avoid offset bugs)
     fragCoord  — gl_FragCoord.xy, pixels, origin BOTTOM-left
     texUV      — fragCoord / resolution, [0..1], origin bottom-left
     fragUV     — aspect-corrected centered: (fragCoord - 0.5*res)/min(res),
                  so y in [-0.5..0.5], x scaled by aspect. Origin center.
     cardPt     — card emission point in fragUV space (uniform u_cardPt).
                  JS computes it from the DOM card's bounding box, converted
                  into the SAME fragUV space (see cardPointFragUV()).
     portalPt   — portal center in fragUV space (uniform u_portalPt).
     u_input    — pointer in [0..1], top-left origin in the wrapper. JS
                  flips Y (1 - input.y) before upload so it matches fragUV's
                  bottom-up orientation.
     mediaUV    — media texture UV, cover-fit into the portal disc.

   References
     - iq's 2D SDF + FBM articles (annulus, domain warping).
     - hero-liquid-data-core (this repo) for the raw-WebGL2 fullscreen-
       triangle scaffold, PCG grain, parseHex, cover-fit sampling.
     - hero-rain-on-glass (this repo) for the GL texture upload + cover-fit
       coverUV() pattern and u_bgSize handling.
     - Bézier particle ride: standard quadratic Bézier B(t) interpolation.
   ───────────────────────────────────────────────────────────────────────── */
const VERT = `#version 300 es
in vec2 a_position;
void main() { gl_Position = vec4(a_position, 0.0, 1.0); }`;
const FRAG = `#version 300 es
precision highp float;
out vec4 outColor;

// Coordinate spaces (mirror of the JS comment block):
//   fragCoord — gl_FragCoord.xy, pixels, origin bottom-left
//   texUV     — fragCoord / u_resolution, [0..1], origin bottom-left
//   fragUV    — (fragCoord - 0.5*res)/min(res); y in [-0.5..0.5], origin center
//   cardPt    — card emission point, fragUV space (u_cardPt)
//   portalPt  — portal center, fragUV space (u_portalPt)
//   mediaUV   — media texture UV, cover-fit inside the portal disc
//   u_input   — pointer [0..1]; JS already flipped Y so it is bottom-up

uniform vec2  u_resolution;
uniform float u_time;
uniform vec2  u_input;
uniform float u_inputActive;

uniform sampler2D u_media;
uniform vec2  u_mediaSize;       // native media px (for cover-fit aspect)
uniform float u_hasMedia;        // 1 if a media texture is bound

uniform vec2  u_cardPt;          // emission point (card inner edge), fragUV
uniform vec2  u_portalPt;        // portal center, fragUV

uniform float u_portalRadius;    // ring radius in fragUV units
uniform vec3  u_portalColor;     // ring/energy color
uniform vec3  u_accentColor;     // particle + shimmer accent
uniform float u_glow;            // master glow intensity
uniform float u_swirlSpeed;      // interior vortex speed

uniform float u_particleDensity; // 0..1 → count scaling
uniform float u_particleSpeed;   // stream flow speed
uniform float u_revealStyle;     // 0 dissolve, 1 iris, 2 scanline
uniform float u_revealAmount;    // 0..1 settle point of the reveal cycle

uniform vec3  u_bgTop;
uniform vec3  u_bgBottom;
uniform float u_transparent;

const float PI  = 3.14159265359;
const float TAU = 6.28318530718;

// ---- Hash / value-noise / FBM (no fract(sin) for grain; this noise is for
//      smooth fields where banding is harmless, but we still use a clean
//      multi-component hash to avoid the worst moire). ----
float hash21(vec2 p) {
	p = fract(p * vec2(123.34, 345.45));
	p += dot(p, p + 34.345);
	return fract(p.x * p.y);
}
float vnoise(vec2 p) {
	vec2 i = floor(p), f = fract(p);
	vec2 u = f * f * (3.0 - 2.0 * f);
	float a = hash21(i + vec2(0.0, 0.0));
	float b = hash21(i + vec2(1.0, 0.0));
	float c = hash21(i + vec2(0.0, 1.0));
	float d = hash21(i + vec2(1.0, 1.0));
	return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
// PERF: 3 octaves (was 5) — visually indistinguishable at portal scale, the
// fine high-freq octaves were lost in the swirl motion anyway.
float fbm(vec2 p) {
	float s = 0.0, a = 0.5;
	for (int i = 0; i < 3; i++) { s += a * vnoise(p); p = p * 2.02 + 11.3; a *= 0.5; }
	return s;
}

// Cover-fit UV (CSS object-fit: cover) so non-matching media isn't stretched.
// disc-local uv is [0..1]² over the portal's square bounding box.
vec2 coverUV(vec2 uv) {
	float mediaAspect = u_mediaSize.x / max(u_mediaSize.y, 1.0);
	// The portal bounding box is square, so target aspect = 1.
	vec2 scale = vec2(1.0);
	if (mediaAspect > 1.0) scale.x = 1.0 / mediaAspect;   // wide media: crop sides
	else                   scale.y = mediaAspect;          // tall media: crop top/bot
	return (uv - 0.5) * scale + 0.5;
}

// Quadratic Bézier point. Control pt bows the stream so it arcs, not a
// straight laser. ctrl is derived from card→portal midpoint pushed up.
vec2 bezier(vec2 a, vec2 c, vec2 b, float t) {
	float mt = 1.0 - t;
	return mt * mt * a + 2.0 * mt * t * c + t * t * b;
}

void main() {
	vec2 res = u_resolution;
	vec2 fragUV = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);
	vec2 texUV  = gl_FragCoord.xy / res;

	// ---- Background: vertical gradient + soft vignette ----
	float ty = clamp(texUV.y, 0.0, 1.0);
	vec3 bg = mix(u_bgBottom, u_bgTop, smoothstep(0.0, 1.0, ty));
	float vign = smoothstep(1.25, 0.15, length(fragUV * vec2(1.0, 1.25)));
	bg *= 0.55 + 0.45 * vign;
	// A faint colored ambience leaking from the portal across the scene.
	float ambient = exp(-length(fragUV - u_portalPt) / 0.9);
	bg += u_portalColor * ambient * 0.10 * u_glow;
	vec3 col = (u_transparent > 0.5) ? vec3(0.0) : bg;
	float alpha = (u_transparent > 0.5) ? 0.0 : 1.0;

	// ===================================================================
	//  PORTAL
	// ===================================================================
	vec2 pp = fragUV - u_portalPt;
	float pr = length(pp + 1e-4);                 // guard /0 at exact center
	float ang = atan(pp.y, pp.x);
	float R = u_portalRadius;
	float ringHalf = R * 0.085;                   // ring band half-width

	// Annulus SDF — distance to the ring centerline.
	float ringDist = abs(pr - R);
	// Bright lip: sharp core + broad halo.
	float ringCore = exp(-pow(ringDist / (ringHalf * 0.55), 2.0));
	float ringHalo = exp(-pow(ringDist / (ringHalf * 2.6), 2.0));

	// Swirling interior energy: angular-banded domain-warped FBM advected in
	// time → a vortex. Sampled in polar so it spins around the ring.
	float swirlT = u_time * u_swirlSpeed;
	vec2 polar = vec2(ang * 2.2 + pr * 5.0 - swirlT * 1.3, pr * 4.0 + swirlT * 0.5);
	// PERF: dropped the nested-fbm domain warp (was fbm(polar + fbm(...))).
	// A cheap sin offset gives swirl texture variation at a fraction of the cost.
	float warp = fbm(polar + vec2(sin(polar.y * 1.3 + swirlT * 0.4) * 0.6, 0.0));
	// Energy is densest just inside the rim, thinning toward the center
	// (so the media in the middle isn't washed out).
	float insideMask = smoothstep(R + ringHalf, R - ringHalf * 0.2, pr);
	float rimward = smoothstep(0.0, R, pr);       // 0 center → 1 rim
	// Energy is concentrated toward the rim (rimward^2) and thin in the
	// middle so the revealed media stays the focal point, not the swirl.
	float energy = warp * insideMask * (0.08 + 0.92 * rimward * rimward);

	// ---- Media reveal inside the disc ----
	float discMask = smoothstep(R + ringHalf * 0.4, R - ringHalf * 0.2, pr); // hard-ish disc
	vec3 mediaCol = vec3(0.0);
	float mediaShow = 0.0;
	if (u_hasMedia > 0.5 && discMask > 0.001) {
		// disc-local uv: map the portal square box to [0..1]², then cover-fit.
		vec2 boxUV = (pp / (R * 1.0)) * 0.5 + 0.5;   // [-R..R] → [0..1]
		vec2 muv = coverUV(boxUV);
		// Caustic shimmer: drift the sample UV slightly with low-freq noise so
		// even a still image "breathes" like wet film under the portal.
		vec2 shimmer = vec2(
			fbm(boxUV * 3.0 + vec2(u_time * 0.15, 0.0)),
			fbm(boxUV * 3.0 + vec2(0.0, u_time * 0.12))
		) - 0.5;
		muv += shimmer * 0.010;
		// flipY: texture uploaded with FLIP_Y false, fragUV is bottom-up, so
		// sample at 1.0 - v to show the image right-side-up.
		mediaCol = texture(u_media, vec2(muv.x, 1.0 - muv.y)).rgb;

		// Dissolve front. radial distance 0(center)..1(rim).
		float rN = clamp(pr / R, 0.0, 1.0);
		// A looping develop cycle: the front sweeps out then holds at
		// u_revealAmount. rank in [0..1]; a pixel is shown where rank < front.
		// front spans [-edge .. 1+edge] so that at u_revealAmount=1 the WHOLE
		// disc (rank up to 1.0) is fully revealed — no half-faded outer band.
		float edge = 0.12;
		float front = mix(-edge, 1.0 + edge, u_revealAmount);
		float rank;
		if (u_revealStyle < 0.5) {
			// dissolve: noise-broken radial front
			float n = fbm(boxUV * 6.0 + 3.1);
			rank = clamp(rN * 0.78 + (n - 0.5) * 0.35 + 0.17, 0.0, 1.0);
		} else if (u_revealStyle < 1.5) {
			// iris: clean radial front
			rank = rN;
		} else {
			// scanline: vertical front + faint noise
			rank = clamp(boxUV.y * 0.85 + fbm(boxUV * 5.0) * 0.15, 0.0, 1.0);
		}
		mediaShow = smoothstep(front + edge, front - edge, rank) * discMask;
		// Shimmer band riding the dissolve edge — bright accent line. Only
		// visible mid-develop (fades out once fully revealed/hidden).
		float bandActive = smoothstep(0.0, 0.12, u_revealAmount) * smoothstep(1.0, 0.88, u_revealAmount);
		float band = exp(-pow((rank - front) / edge, 2.0));
		mediaCol += u_accentColor * band * 0.6 * bandActive * discMask;
	}

	// Center fill when no media: a soft portal "void" glow so it never looks
	// like an empty hole.
	vec3 voidGlow = u_portalColor * (0.10 + 0.20 * (1.0 - rimward)) * insideMask;

	// Compose portal interior: media (where revealed) over void/energy.
	// Lift the media a touch and tint its shadows toward the portal color so
	// dark clips still read inside the glowing disc, then fade the swirling
	// energy down where media is showing so the output stays legible.
	vec3 mediaLit = mediaCol * 1.15 + u_portalColor * 0.06;
	vec3 interior = mix(voidGlow, mediaLit, mediaShow);
	interior += u_portalColor * energy * 0.9 * u_glow * (1.0 - 0.7 * mediaShow);
	// Lay interior into the scene under the ring.
	col = mix(col, interior, clamp(insideMask, 0.0, 1.0));
	if (u_transparent > 0.5) alpha = max(alpha, insideMask);

	// Ring on top — additive bright lip + accent-tinted halo.
	vec3 ringCol = mix(u_portalColor, vec3(1.0), 0.45) * ringCore * 1.7
	             + u_portalColor * ringHalo * 0.9;
	// Rotating bright nodes around the ring (energy concentrators).
	float nodes = pow(max(0.0, sin(ang * 6.0 - swirlT * 2.0)), 8.0);
	ringCol += mix(u_portalColor, u_accentColor, 0.5) * nodes * ringCore * 1.2;
	col += ringCol * u_glow;
	if (u_transparent > 0.5) alpha = max(alpha, clamp((ringCore + ringHalo * 0.6) * u_glow, 0.0, 1.0));

	// ===================================================================
	//  PARTICLE STREAM  (card → portal, riding a quadratic Bézier)
	// ===================================================================
	// Control point: midpoint of card→portal, pushed perpendicular so the
	// stream arcs gracefully (a gentle catenary-like bow).
	vec2 a = u_cardPt;
	vec2 b = u_portalPt;
	vec2 mid = (a + b) * 0.5;
	vec2 dir = normalize(b - a + 1e-4);
	vec2 perp = vec2(-dir.y, dir.x);
	vec2 ctrl = mid + perp * 0.12 - vec2(0.0, 0.02);

	// Pointer can nudge the control point so the stream "leans" toward the
	// cursor — subtle, only when active.
	if (u_inputActive > 0.5) {
		vec2 ip = (u_input - 0.5) * vec2(res.x / res.y, 1.0);
		ctrl += (ip - ctrl) * 0.12;
	}

	float stream = 0.0;
	// PERF: hard cap dropped 90 → 64 (fill-rate friendlier; default density 0.6
	// already only requested ~65, and at high density 64 particles read as a
	// continuous stream — no visible thinning).
	int N = int(20.0 + u_particleDensity * 44.0);
	for (int i = 0; i < 64; i++) {
		if (i >= N) break;
		float fi = float(i);
		// Per-particle phase so they spread along the path; looping in time.
		float seed = hash21(vec2(fi, 7.0));
		float t = fract(seed + u_time * u_particleSpeed * (0.6 + seed * 0.8));
		vec2 P = bezier(a, ctrl, b, t);
		// Slight lateral jitter so the stream has thickness, not a 1px wire.
		float jitter = (hash21(vec2(fi, floor(u_time * u_particleSpeed + seed))) - 0.5);
		P += perp * jitter * 0.03;
		float d = length(fragUV - P);
		// PERF: single gaussian per particle (was core + halo = 2 exp(pow)).
		// Slightly larger size compensates so the stream still reads soft.
		float sz = 0.008 + seed * 0.005;
		float g = exp(-pow(d / sz, 2.0));
		// Fade in near the card, fade out as it dives into the ring (so none
		// "pop" at the endpoints — the near-plane-fade analog).
		float endFade = smoothstep(0.0, 0.12, t) * smoothstep(1.0, 0.82, t);
		stream += g * endFade;
	}
	vec3 streamCol = mix(u_portalColor, u_accentColor, 0.65) * stream * 1.3 * u_glow;
	col += streamCol;
	if (u_transparent > 0.5) alpha = max(alpha, clamp(stream * u_glow, 0.0, 1.0));

	// Glow anchor under the card emission point — a soft bloom so the stream
	// clearly originates from the card.
	float anchor = exp(-length(fragUV - a) / 0.10);
	col += mix(u_portalColor, u_accentColor, 0.4) * anchor * 0.5 * u_glow;
	if (u_transparent > 0.5) alpha = max(alpha, clamp(anchor * 0.5 * u_glow, 0.0, 1.0));

	// ---- Tonemap (Reinhard) + gamma ----
	col = col / (1.0 + col);
	col = pow(col, vec3(1.0 / 1.04));

	// ---- Film grain: multi-step integer hash (PCG2D), no fract(sin) ----
	uvec2 gh = uvec2(gl_FragCoord.xy) ^ uvec2(uint(u_time * 73.7), uint(u_time * 51.3) + 9u);
	gh = gh * 1664525u + 1013904223u;
	gh.x += gh.y * 1664525u; gh.y += gh.x * 1664525u; gh ^= (gh >> 16u);
	col += (float(gh.x & 0xFFu) / 255.0 - 0.5) * 0.014;

	outColor = vec4(clamp(col, 0.0, 1.0), clamp(alpha, 0.0, 1.0));
}`;
/* ── Helpers ────────────────────────────────────────────────────────────── */
function parseHex(hex) {
    const h = (hex || '').replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(full || '000000', 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function isVideoUrl(url) {
    return /\.(mp4|webm|mov|ogv|ogg|m4v)(\?|#|$)/i.test(url || '');
}
function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const err = gl.getShaderInfoLog(s);
        console.error('[ai-video-portal] shader compile failed:', err);
        gl.deleteShader(s);
        throw new Error(err || 'compile failed');
    }
    return s;
}
const REVEAL_INDEX = { dissolve: 0, iris: 1, scanline: 2 };
function AiVideoPortalHero(props) {
    const { size, input, reducedMotion, 
    // Prompt card
    cardSide = 'left', // 'left' | 'right' — portal sits opposite
    promptText = 'Low-angle photo from inside a sandstone slot canyon. Swirling, fluid rock walls in deep purple and vibrant orange curve upward, framing a smooth, oval opening to a bright, clear turquoise sky.', promptModel = 'image-gen v3', cardTitle = 'Prompt', generateLabel = 'Generate', 
    // Generated media (image OR video URL)
    generatedMedia = 'https://crazygl.com/samples/nature5.avif', 
    // Portal
    portalRadius = 0.30, portalColor = '#5ad0ff', accentColor = '#c08bff', glow = 1.0, swirlSpeed = 0.6, 
    // Particle stream
    particleDensity = 0.6, particleSpeed = 0.35, 
    // Reveal
    revealStyle = 'dissolve', // 'dissolve' | 'iris' | 'scanline'
    revealCycle = 7.0, // seconds for one develop loop
    // Atmosphere
    bgTop = '#0b1326', bgBottom = '#04060f', transparentBackground = false, } = props;
    const content = useContent(props);
    const [assetsReady, setAssetsReady] = React.useState(false);
    useHeroReady(props, { until: assetsReady });
    const stageRef = React.useRef(null);
    const cardRef = React.useRef(null);
    const canvasRef = React.useRef(null);
    const glRef = React.useRef(null);
    const programRef = React.useRef(null);
    const uRef = React.useRef({});
    const texRef = React.useRef(null);
    const mediaSizeRef = React.useRef({ w: 1280, h: 720 });
    const videoRef = React.useRef(null);
    const videoReadyRef = React.useRef(false);
    const hasMediaRef = React.useRef(false);
    // StrictMode-safe load guard: each load run bumps the epoch; stale async
    // callbacks check their epoch before touching GL state.
    const loadEpochRef = React.useRef(0);
    // Decoded still image awaiting GL upload. The download/decode is kicked off
    // as early as possible (in parallel with shader compile/link); the upload
    // then runs as soon as BOTH the pixels and the GL texture are ready —
    // whichever finishes last calls flushPendingUpload().
    const pendingImageRef = React.useRef(null);
    const portalOnRight = cardSide !== 'right'; // card left → portal right
    // Upload a decoded still image into the media texture once both are ready.
    // Called from whichever finishes last: the image decode (media effect) or
    // the GL init. The epoch guard rejects pixels from a superseded load.
    const flushPendingImage = React.useCallback(() => {
        const gl = glRef.current;
        const tex = texRef.current;
        const pending = pendingImageRef.current;
        if (!gl || !tex || !pending)
            return;
        if (pending.epoch !== loadEpochRef.current) {
            pendingImageRef.current = null;
            return;
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pending.src);
        mediaSizeRef.current = { w: Math.max(1, pending.w), h: Math.max(1, pending.h) };
        pendingImageRef.current = null;
        hasMediaRef.current = true;
        setAssetsReady(true);
    }, []);
    /* ── Media load (image OR video), StrictMode-safe via epoch guard ─────── */
    // Declared BEFORE GL init so the network download starts first, overlapping
    // shader compile/link. This effect does NOT wait on GL readiness — for a
    // still image the decoded pixels are parked in pendingImageRef and uploaded
    // by flushPendingImage() once the GL texture exists (called from here on
    // decode, and from GL init on completion — whichever finishes last wins).
    React.useEffect(() => {
        const epoch = ++loadEpochRef.current;
        hasMediaRef.current = false;
        videoReadyRef.current = false;
        pendingImageRef.current = null;
        // Tear down any previous video element.
        const teardownVideo = () => {
            const v = videoRef.current;
            if (v) {
                try {
                    v.pause();
                }
                catch { }
                v.removeAttribute('src');
                try {
                    v.load();
                }
                catch { }
            }
            videoRef.current = null;
        };
        teardownVideo();
        if (!generatedMedia) {
            setAssetsReady(true);
            return;
        }
        if (isVideoUrl(generatedMedia)) {
            const v = document.createElement('video');
            v.muted = true;
            v.loop = true;
            v.playsInline = true;
            v.autoplay = true;
            v.crossOrigin = 'anonymous';
            v.src = generatedMedia;
            videoRef.current = v;
            const onMeta = () => {
                if (loadEpochRef.current !== epoch)
                    return;
                mediaSizeRef.current = {
                    w: v.videoWidth || 1280,
                    h: v.videoHeight || 720,
                };
                v.play().catch(() => { });
                videoReadyRef.current = true;
                hasMediaRef.current = true; // frames pushed in rAF
                setAssetsReady(true);
            };
            v.addEventListener('loadedmetadata', onMeta, { once: true });
        }
        else {
            const img = new Image();
            img.crossOrigin = 'anonymous';
            img.decoding = 'async';
            img.onload = () => {
                if (loadEpochRef.current !== epoch)
                    return; // stale
                pendingImageRef.current = { src: img, w: img.naturalWidth, h: img.naturalHeight, epoch };
                flushPendingImage(); // uploads now if GL is ready; else GL init will
            };
            img.onerror = () => { /* leave fallback 1x1; log once */ console.error('[ai-video-portal] media load failed:', generatedMedia); };
            img.src = generatedMedia;
        }
        return () => {
            // Bumping the epoch on cleanup invalidates in-flight callbacks.
            loadEpochRef.current++;
            pendingImageRef.current = null;
            teardownVideo();
        };
    }, [generatedMedia, flushPendingImage]);
    /* ── GL init (program + buffer + uniforms + texture object) ───────────── */
    React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const gl = canvas.getContext('webgl2', {
            antialias: false,
            alpha: true,
            premultipliedAlpha: false,
        });
        if (!gl)
            return;
        glRef.current = gl;
        try {
            const program = gl.createProgram();
            gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERT));
            gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAG));
            gl.linkProgram(program);
            if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
                console.error('[ai-video-portal] link failed:', gl.getProgramInfoLog(program));
                throw new Error('link');
            }
            programRef.current = program;
            gl.useProgram(program);
            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
            const loc = gl.getAttribLocation(program, 'a_position');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            for (const name of [
                'u_resolution', 'u_time', 'u_input', 'u_inputActive',
                'u_media', 'u_mediaSize', 'u_hasMedia',
                'u_cardPt', 'u_portalPt',
                'u_portalRadius', 'u_portalColor', 'u_accentColor', 'u_glow', 'u_swirlSpeed',
                'u_particleDensity', 'u_particleSpeed', 'u_revealStyle', 'u_revealAmount',
                'u_bgTop', 'u_bgBottom', 'u_transparent',
            ]) {
                uRef.current[name] = gl.getUniformLocation(program, name);
            }
            // Sampler-to-unit binding once at init.
            gl.uniform1i(uRef.current.u_media, 0);
            // Create the media texture object now; uploads happen in the load
            // effect. Seed with a 1x1 so sampling is valid before media loads.
            const tex = gl.createTexture();
            texRef.current = tex;
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([10, 18, 40, 255]));
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            // If a still image already finished downloading while we were
            // compiling/linking, upload it now (the network fetch overlapped the
            // GL init instead of waiting in series behind it).
            flushPendingImage();
        }
        catch (e) {
            console.error('[ai-video-portal] init error:', e);
        }
    }, [flushPendingImage]);
    /* ── Canvas sizing ────────────────────────────────────────────────────── */
    React.useEffect(() => {
        const canvas = canvasRef.current;
        const gl = glRef.current;
        if (!canvas || !gl)
            return;
        const renderScale = 0.8; // fill-rate friendly; the portal is soft anyway
        const dpr = Math.min(size.dpr, 1.5) * renderScale;
        const w = Math.max(1, Math.floor(size.width * dpr));
        const h = Math.max(1, Math.floor(size.height * dpr));
        if (canvas.width !== w)
            canvas.width = w;
        if (canvas.height !== h)
            canvas.height = h;
        gl.viewport(0, 0, w, h);
    }, [size.width, size.height, size.dpr]);
    /* Compute the card emission point in fragUV space from the DOM card's
       live bounding box. fragUV = (px - 0.5*res)/min(res), origin center,
       y bottom-up — so we flip the DOM's top-down y. Emission point is the
       card's inner-vertical-center edge (the side that faces the portal). */
    const cardPointFragUV = React.useCallback(() => {
        const stage = stageRef.current;
        const card = cardRef.current;
        if (!stage || !card) {
            // Fallback to a sensible default opposite the portal.
            return [portalOnRight ? -0.45 : 0.45, 0.0];
        }
        const sr = stage.getBoundingClientRect();
        const cr = card.getBoundingClientRect();
        const w = sr.width || 1;
        const h = sr.height || 1;
        const minD = Math.min(w, h);
        // Inner edge x = the card edge facing the portal.
        const edgeX = portalOnRight ? cr.right : cr.left;
        const cyPx = cr.top + cr.height / 2;
        // To stage-local pixels.
        const lx = edgeX - sr.left;
        const lyTop = cyPx - sr.top;
        // To fragUV (center origin, y bottom-up).
        const fx = (lx - 0.5 * w) / minD;
        const fy = (0.5 * h - lyTop) / minD; // flip Y
        return [fx, fy];
    }, [portalOnRight]);
    const effSwirl = reducedMotion ? 0 : swirlSpeed;
    const effParticleSpeed = reducedMotion ? 0 : particleSpeed;
    useHeroAnimationFrame(props.rootRef, ({ elapsed }) => {
        const gl = glRef.current;
        const program = programRef.current;
        const canvas = canvasRef.current;
        if (!gl || !program || !canvas)
            return;
        const u = uRef.current;
        gl.useProgram(program);
        // Push a fresh video frame each tick (VideoTexture analog for raw GL).
        if (videoRef.current && videoReadyRef.current && texRef.current) {
            const v = videoRef.current;
            if (v.readyState >= 2) {
                try {
                    gl.activeTexture(gl.TEXTURE0);
                    gl.bindTexture(gl.TEXTURE_2D, texRef.current);
                    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
                    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, v);
                }
                catch { }
            }
        }
        // Portal center in fragUV: opposite the card, vertically centered,
        // pushed toward the outer third.
        const portalX = portalOnRight ? 0.40 : -0.40;
        const portalY = 0.0;
        const [cardX, cardY] = cardPointFragUV();
        const [pcR, pcG, pcB] = parseHex(portalColor);
        const [acR, acG, acB] = parseHex(accentColor);
        const [btR, btG, btB] = parseHex(bgTop);
        const [bbR, bbG, bbB] = parseHex(bgBottom);
        // Reveal cycle: triangle wave 0→1→hold so the image develops then
        // settles, then re-develops. reducedMotion freezes fully revealed.
        let revealAmount;
        if (reducedMotion) {
            revealAmount = 1.0;
        }
        else {
            const cyc = Math.max(2.0, revealCycle);
            const phase = (elapsed % cyc) / cyc; // 0..1
            // Develop 0→1 over the first 28%, HOLD fully revealed for the long
            // middle (so the generated clip is on screen most of the time and a
            // random poster capture catches the finished image), then a brief
            // dissolve-out at the very end before the loop restarts.
            if (phase < 0.28)
                revealAmount = phase / 0.28;
            else if (phase < 0.92)
                revealAmount = 1.0;
            else
                revealAmount = 1.0 - (phase - 0.92) / 0.08;
            revealAmount = Math.min(1.0, Math.max(0.0, revealAmount));
        }
        gl.uniform2f(u.u_resolution, canvas.width, canvas.height);
        gl.uniform1f(u.u_time, elapsed);
        gl.uniform2f(u.u_input, input.x, 1 - input.y);
        gl.uniform1f(u.u_inputActive, input.active ? 1 : 0);
        gl.uniform1f(u.u_hasMedia, hasMediaRef.current ? 1 : 0);
        gl.uniform2f(u.u_mediaSize, mediaSizeRef.current.w, mediaSizeRef.current.h);
        gl.uniform2f(u.u_cardPt, cardX, cardY);
        gl.uniform2f(u.u_portalPt, portalX, portalY);
        gl.uniform1f(u.u_portalRadius, Math.max(0.12, Math.min(0.5, portalRadius)));
        gl.uniform3f(u.u_portalColor, pcR, pcG, pcB);
        gl.uniform3f(u.u_accentColor, acR, acG, acB);
        gl.uniform1f(u.u_glow, glow);
        gl.uniform1f(u.u_swirlSpeed, effSwirl);
        gl.uniform1f(u.u_particleDensity, Math.max(0, Math.min(1, particleDensity)));
        gl.uniform1f(u.u_particleSpeed, effParticleSpeed);
        gl.uniform1f(u.u_revealStyle, REVEAL_INDEX[revealStyle] ?? 0);
        gl.uniform1f(u.u_revealAmount, revealAmount);
        gl.uniform3f(u.u_bgTop, btR, btG, btB);
        gl.uniform3f(u.u_bgBottom, bbR, bbG, bbB);
        gl.uniform1f(u.u_transparent, transparentBackground ? 1 : 0);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    });
    // Layout: the prompt card occupies the vertical center on the card side,
    // so the heading is anchored to the TOP band on that same side — they
    // stack (heading above card) instead of colliding at mid-height.
    const contentAlign = portalOnRight
        ? { justifyContent: 'flex-start', alignItems: 'flex-start', textAlign: 'left',
            paddingTop: 'clamp(2rem, 7vh, 4.5rem)',
            paddingLeft: 'clamp(2rem, 6vw, 5rem)', paddingRight: '42%' }
        : { justifyContent: 'flex-end', alignItems: 'flex-start', textAlign: 'right',
            paddingTop: 'clamp(2rem, 7vh, 4.5rem)',
            paddingRight: 'clamp(2rem, 6vw, 5rem)', paddingLeft: '42%' };
    return (_jsxs(_Fragment, { children: [_jsxs("crazygl-stage", { ref: stageRef, style: {
                    position: 'absolute',
                    inset: 0,
                    zIndex: 0,
                    overflow: 'hidden',
                    background: transparentBackground ? 'transparent' : undefined,
                }, children: [_jsx("canvas", { ref: canvasRef, className: "crazygl-avp-canvas", "aria-hidden": "true" }), _jsxs("div", { className: "crazygl-avp-card", ref: cardRef, "data-side": cardSide, "aria-hidden": "true", children: [_jsxs("div", { className: "crazygl-avp-card-head", children: [_jsx("span", { className: "crazygl-avp-card-dot" }), _jsx("span", { className: "crazygl-avp-card-title", children: cardTitle }), _jsx("span", { className: "crazygl-avp-card-model", children: promptModel })] }), _jsxs("div", { className: "crazygl-avp-card-prompt", children: [promptText, _jsx("span", { className: "crazygl-avp-caret" })] }), _jsxs("div", { className: "crazygl-avp-card-foot", children: [_jsx("span", { className: "crazygl-avp-gen", children: generateLabel }), _jsx("span", { className: "crazygl-avp-gen-spark" })] })] })] }), _jsx("crazygl-content", { style: {
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    zIndex: 1,
                    pointerEvents: 'none',
                    ...contentAlign,
                }, children: _jsx("div", { className: "crazygl-avp-content", children: content.node }) })] }));
}
export { metadata };
export default function AiVideoPortal(props) {
    return _jsx(CrazyGLWrapper, { hero: AiVideoPortalHero, metadata: metadata, ...props });
}
