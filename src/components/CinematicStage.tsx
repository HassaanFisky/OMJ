import {
  forwardRef,
  memo,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { AudioController } from "../audio/AudioController";
import { FilmEngine } from "../animation/FilmEngine";
import { createParticleEngine, type ViewBox } from "../animation/ParticleEngine";
import { BearRig } from "../characters/BearRig";
import { createBearPainter } from "../characters/BearAnimations";
import {
  resolveAuthoritativeEnv,
  type LiveOpeningContext,
} from "../environment/weatherState";
import {
  attachHand,
  clamp,
  MIRROR_CENTER_X,
  targetFor,
  worldPoint,
  type Frame,
} from "../timeline/scenes";
import { validateScore, type Score } from "../timeline/score";
import {
  buildModernBedroomQuads,
  createCamera3D,
  projectQuad,
} from "../stage/Room3D";
import { LyricsDisplay, type LyricsHandle, type SafeBox } from "./LyricsDisplay";
import { CinematicGrade } from "./CinematicGrade";
import { GlassBubble } from "./GlassBubble";

function useReducedMotion() {
  const [reduced, setReduced] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );

  useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(media.matches);
    media.addEventListener("change", update);
    update();
    return () => media.removeEventListener("change", update);
  }, []);

  return reduced;
}

export interface StageHandle {
  resetOrbit(): void;
}

interface StageProps {
  controller: AudioController;
  score: Score;
  duration: number;
  active: boolean;
  captionsVisible: boolean;
  openingContext: LiveOpeningContext | null;
  playbackRate: number;
}

/* ── ending: the room the final camera must frame ─────────────────────────── */

/**
 * The room's actual contents, in the film's art coordinates.
 *
 * Measured from the authored art, not guessed: the nightstand group sits at
 * `translate(80 610)` and spans x≈90..270, the mirror/vanity tops out at y≈-223,
 * the bed runs to y≈1038, and the bookshelf — the last thing on the right — is
 * at `translate(1680 480)` and ends at x≈1825.
 *
 * This deliberately excludes the room's full-bleed wallpaper (`-1200..3400`)
 * and floor bleed, which are unbounded backdrop, not content. Framing on those
 * would zoom out until the furniture was a speck in an empty wall; framing on
 * the contents is what makes the ending read as "the whole room".
 */
const ROOM_ART_BOUNDS = { x: 40, y: -223, width: 1785, height: 1261 } as const;

interface ArtBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Viewport aspect, clamped the same way the camera clamps it. */
export function viewportAspect(width: number, height: number): number {
  return Math.max(0.25, width / Math.max(1, height));
}

/** The film's authored base frame for a given viewport aspect. */
export function baseFrame(width: number, height: number) {
  const aspect = viewportAspect(width, height);
  const SAFE_W = 760;
  const SAFE_H = 1040;

  if (aspect >= SAFE_W / SAFE_H) {
    return { width: SAFE_H * aspect, height: SAFE_H };
  }
  return { width: SAFE_W, height: SAFE_W / aspect };
}

/**
 * The camera framing that holds the entire room, solved against the room's own
 * bounds and the viewport's aspect ratio.
 *
 * This is the settled framing of the ending's pull-back. It is a viewBox — the
 * camera's field of view and aim — exactly like every other shot in the film,
 * so the room is framed by moving the camera and nothing else. No furniture is
 * scaled or repositioned to fake a wide shot, and the room's proportions are
 * never altered.
 *
 * A single `zoom` number cannot express this: zoom is floored at 0.48, and on a
 * portrait phone the room is far wider than the viewport, so holding its full
 * width needs a wider field of view than that floor allows. Solving here also
 * makes the shot correct on every screen rather than only where it was authored.
 */
export function roomFitBox(width: number, height: number): ArtBox {
  const aspect = viewportAspect(width, height);

  /*
   * Breathing room is added per axis, in *frame* terms rather than by inflating
   * both sides equally. The room is wider than it is tall, so a single combined
   * margin would either overflow the width or leave a dead band down one side.
   */
  const PAD = 20;
  const roomW = ROOM_ART_BOUNDS.width + PAD * 2;
  const roomH = ROOM_ART_BOUNDS.height + PAD * 1.5;

  // Contain the room on both axes at this aspect.
  const boxW = Math.max(roomW, roomH * aspect);
  const boxH = boxW / aspect;

  const centreX = ROOM_ART_BOUNDS.x + ROOM_ART_BOUNDS.width / 2;
  const centreY = ROOM_ART_BOUNDS.y + ROOM_ART_BOUNDS.height / 2;

  return {
    x: centreX - boxW / 2,
    y: centreY - boxH / 2,
    width: boxW,
    height: boxH,
  };
}

/**
 * Geometry for the ending's glass dome, solved against the live stage.
 *
 * Two constraints have to hold at once, on every screen:
 *
 *   1. The dome must be fully on screen, so it reads as an object rather than
 *      a shape cropped by the viewport. That fixes its radius at just under
 *      half of the *shorter* stage dimension — a circle, by construction.
 *   2. The complete room must sit inside it, with nothing left outside the
 *      glass. A room is wider than it is tall, so on a wide screen this needs
 *      the camera further back than the plain room fit; the required viewBox is
 *      derived from the room's diagonal, which is the only measurement that
 *      guarantees the corners are enclosed too.
 *
 * `radiusPx` is emitted in pixels (not percentages) because the two axes of a
 * stage are different lengths: a percentage radius would be an ellipse. Pixels
 * plus `aspect-ratio: 1` make circularity a fact rather than a hope.
 */
export function bubbleGeometry(stageWidth: number, stageHeight: number) {
  const w = stageWidth > 0 && Number.isFinite(stageWidth) ? stageWidth : 1440;
  const h = stageHeight > 0 && Number.isFinite(stageHeight) ? stageHeight : 900;

  /*
   * Solve the fit on both axes instead of guessing a fraction of the short side.
   *
   * The keepsake is the dome *plus* its plinth, so the object spans 1.13r above
   * the dome's centre and 1.238r below it (see the `.bubble-base` metrics). Two
   * independent limits follow:
   *
   *   vertical   — 1.238r must clear the bottom of the frame  → r ≤ 0.38·h
   *   horizontal — the dome is 2r wide, the plinth 1.16r          → r ≤ 0.49·w
   *
   * Taking the smaller keeps the object whole on a wide desktop *and* lets a
   * portrait phone use its full width, which a `min(w, h)` fraction did not:
   * there the short side is the width, so the dome was needlessly small.
   */
  const radiusPx = Math.min(w * 0.49, h * 0.38);

  const PAD = 20;
  const roomW = ROOM_ART_BOUNDS.width + PAD * 2;
  const roomH = ROOM_ART_BOUNDS.height + PAD * 1.5;
  const diagonal = Math.hypot(roomW, roomH);

  /*
   * Scale the room so its diagonal spans the dome's diameter, then convert that
   * to a viewBox. Fitting the diagonal — not the box — is what keeps the
   * corners of the room inside the circle.
   */
  const scale = (radiusPx * 2) / diagonal;
  const boxW = w / scale;
  const boxH = boxW / (w / h);

  const centreX = ROOM_ART_BOUNDS.x + ROOM_ART_BOUNDS.width / 2;
  const centreY = ROOM_ART_BOUNDS.y + ROOM_ART_BOUNDS.height / 2;

  return {
    radiusPx,
    box: {
      x: centreX - boxW / 2,
      y: centreY - boxH / 2,
      width: boxW,
      height: boxH,
    } as ArtBox,
  };
}

export const CinematicStage = memo(forwardRef<StageHandle, StageProps>(function CinematicStage({
  controller,
  score,
  duration,
  active,
  captionsVisible,
  openingContext,
  playbackRate,
}, ref) {
  const root = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const svgBack = useRef<SVGSVGElement>(null);
  const svgFront = useRef<SVGSVGElement>(null);
  const lyrics = useRef<LyricsHandle>(null);
  const reduced = useReducedMotion();

  const stageSizeRef = useRef({ width: 1440, height: 900 });
  const openingRef = useRef<LiveOpeningContext | null>(openingContext);
  openingRef.current = openingContext;

  const captionsVisibleRef = useRef(captionsVisible);
  captionsVisibleRef.current = captionsVisible;

  const playbackRateRef = useRef(playbackRate);
  playbackRateRef.current = playbackRate;

  const orbitRef = useRef({
    yaw: 0,
    pitch: 0,
    dragging: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    startYaw: 0,
    startPitch: 0,
    moved: false,
  });

  const gestureRef = useRef({
    holdTimer: 0 as number,
    fastForward: false,
    lastTapTime: 0,
    lastTapSide: "" as "" | "left" | "right",
    lastTapX: 0,
    lastTapY: 0,
  });

  const [orbitHud, setOrbitHud] = useState<number | null>(null);
  const [seekBadge, setSeekBadge] = useState<{ side: "left" | "right"; label: string; key: number } | null>(null);
  const [fastBadge, setFastBadge] = useState(false);

  useImperativeHandle(ref, () => ({
    resetOrbit() {
      orbitRef.current.yaw = 0;
      orbitRef.current.pitch = 0;
      orbitRef.current.dragging = false;
      setOrbitHud(null);
      controller.renderNow();
    },
  }), [controller]);

  useLayoutEffect(() => {
    const element = root.current!;
    const backSvg = svgBack.current!;
    const frontSvg = svgFront.current!;
    const particles = createParticleEngine(canvas.current!);

    const query = (name: string) => {
      const node = element.querySelector<SVGElement>(`[data-node="${name}"]`);
      if (!node) throw new Error(`Missing stage node: ${name}`);
      return node;
    };

    const nodes = Object.fromEntries(
      [
        "skyTopStop", "skyMidStop", "skyBottomStop",
        "room", "window", "sun", "moon", "moonPath", "cold",
        "cloudA", "cloudB", "cloudC", "bed", "message",
        "gifts", "flowers", "ringbox", "cigarette", "phone",
        "thought", "dreamScene", "quilt", "quilt-back", "stoolA", "stoolB",
        "lantern", "letter", "photoGlow", "lampGlow",
        "curtainA", "curtainB", "curtainC",
        "shadowA", "shadowB", "mirrorGroup",
        "mirrorWrapA", "mirrorWrapB", "stageBears",
      ].map((name) => [name, query(name)]),
    );

    const character = (id: string) => {
      const node = element.querySelector<SVGGElement>(`[data-bear="${id}"]`);
      if (!node) throw new Error(`Missing character: ${id}`);
      return createBearPainter(node);
    };

    const paintA = character("a");
    const paintB = character("b");
    const paintMirrorA = character("mirror-a");
    const paintMirrorB = character("mirror-b");
    const paintDreamA = character("dream-a");
    const paintDreamB = character("dream-b");

    const bearAEl = element.querySelector<SVGGElement>('[data-bear="a"]')!;
    const bearBEl = element.querySelector<SVGGElement>('[data-bear="b"]')!;
    const surface = element.querySelector<HTMLElement>(".film-surface")!;
    const bubbleEl = element.querySelector<HTMLElement>('.glass-bubble');

    const valid = duration > 0 && validateScore(score, duration).length === 0;
    const film = valid ? new FilmEngine(score, duration) : null;

    const setOpacity = (name: string, value: number) =>
      nodes[name]!.setAttribute("opacity", String(clamp(value)));

    function computeViewBox(frame: Frame): ViewBox {
      const { width, height } = stageSizeRef.current;
      const base = baseFrame(width, height);

      const zoom = Math.max(0.48, frame.env.zoom || 1);
      const vbW = base.width / zoom;
      const vbH = base.height / zoom;
      const yawRad = (orbitRef.current.yaw * Math.PI) / 180;
      const orbitOffsetX = Math.sin(yawRad) * 185;
      const orbitOffsetY = orbitRef.current.pitch * 4.5;
      const focusX = (frame.env.camX ?? 480) + orbitOffsetX;

      /*
       * The camera's aim point has to move with the *shape* of the frame.
       *
       * On a 16:9 screen the authored frame is 1849 x 1040, so a 900-tall
       * window fills it almost exactly and the horizon lands where it was drawn.
       * On a portrait phone the same aspect-driven frame is 720 x 1560 — and a
       * fixed aim point of 515 then puts 400-odd pixels of empty ceiling above
       * the cornice and crops the floor off the bottom. The picture is not zoomed
       * wrongly; it is being aimed at the same world point from a much taller
       * window.
       *
       * So the aim is biased toward the composition's centre by an amount that
       * grows with the extra height: nothing changes on a wide screen, and a tall
       * screen is pushed down to the room rather than left staring at the ceiling.
       */
      const baseRef = baseFrame(width, height);
      const extraHeight = Math.max(0, baseRef.height - baseRef.width / (16 / 9));
      // Kept deliberately small: the ceiling and cornice now *fill* the top of a
      // portrait frame, so the aim only needs a nudge to keep the window clear of
      // the toolbar at the top and the rug in shot at the bottom.
      const tallBias = extraHeight * 0.018;
      const focusY = 515 + (frame.env.camY ?? 0) + orbitOffsetY + tallBias;

      const shotBox: ViewBox = {
        x: focusX - vbW / 2,
        y: focusY - vbH / 2,
        width: vbW,
        height: vbH,
      };

      /*
       * The ending's pull-back eases `roomFrame` to 1. Blending the *box* rather
       * than switching between two framings keeps the move continuous: at every
       * instant the camera has one field of view aimed at one point, so there is
       * no cut, snap or pop. Furniture is never touched — only the viewBox.
       */
      const roomFrame = clamp(frame.env.roomFrame ?? 0);
      if (roomFrame <= 0) return shotBox;

      const wide = roomFitBox(width, height);
      const revealed: ArtBox = {
        x: shotBox.x + (wide.x - shotBox.x) * roomFrame,
        y: shotBox.y + (wide.y - shotBox.y) * roomFrame,
        width: shotBox.width + (wide.width - shotBox.width) * roomFrame,
        height: shotBox.height + (wide.height - shotBox.height) * roomFrame,
      };

      /*
       * The glass arrives after the reveal. As it does, the camera keeps easing
       * back — the same continuous move, never a second one — until the whole
       * room fits inside the dome instead of merely inside the frame. Both
       * framings are pure viewBoxes, so the room's geometry is untouched.
       *
       * The two fits are *composed*, not stacked. `roomFitBox` already contains
       * the room on both axes, so the bubble framing has to be expressed as a
       * single scale factor relative to it; blending to a second absolutely
       * sized box would ease toward a framing solved from an already-wide one
       * and fly the camera straight past the room.
       */
      const glass = clamp(frame.env.bubble ?? 0);
      if (glass <= 0) return revealed;

      const { box: bubbleBox } = bubbleGeometry(width, height);
      // How much wider the bubble framing is than the plain room fit.
      const contain = Math.max(1, bubbleBox.width / wide.width);
      const t = glass * glass * (3 - 2 * glass); // smoothstep, for a soft settle
      const k = 1 + (contain - 1) * t;

      // Scale about the room's centre, so the move stays a camera pull-back.
      const cx = revealed.x + revealed.width / 2;
      const cy = revealed.y + revealed.height / 2;
      const w2 = revealed.width * k;
      const h2 = revealed.height * k;

      return { x: cx - w2 / 2, y: cy - h2 / 2, width: w2, height: h2 };
    }

    function paint(rawFrame: Frame, time: number, isIntroPreview: boolean): SafeBox[] {
      const frame = rawFrame;
      const env = frame.env;
      const auth = resolveAuthoritativeEnv(env, {
        opening: openingRef.current,
        isIntroPreview,
      });

      // Smooth spring-return on cameraYaw & cameraPitch when not actively dragging
      if (!orbitRef.current.dragging && (Math.abs(orbitRef.current.yaw) > 0.15 || Math.abs(orbitRef.current.pitch) > 0.1)) {
        orbitRef.current.yaw *= 0.88;
        orbitRef.current.pitch *= 0.88;
        if (Math.abs(orbitRef.current.yaw) <= 0.15) orbitRef.current.yaw = 0;
        if (Math.abs(orbitRef.current.pitch) <= 0.1) orbitRef.current.pitch = 0;
      }

      const yaw = orbitRef.current.yaw;
      const yawRad = (yaw * Math.PI) / 180;

      const vb = computeViewBox(frame);
      const vbStr = `${vb.x.toFixed(2)} ${vb.y.toFixed(2)} ${vb.width.toFixed(2)} ${vb.height.toFixed(2)}`;
      backSvg.setAttribute("viewBox", vbStr);
      frontSvg.setAttribute("viewBox", vbStr);

      element.dataset.action = frame.action;
      element.dataset.reduced = String(reduced);
      surface.style.opacity = String(clamp(env.alpha));

      /*
       * The glass dome is laid out here rather than in JSX because its radius
       * depends on the live stage size: it is solved so the dome *contains* the
       * room the camera just framed, on whatever screen is watching. It is a
       * CSS percentage of the stage width, so the ring itself is always a true
       * circle — only how much of the room it can hold varies.
       */
      if (bubbleEl) {
        const presence = clamp(env.bubble ?? 0);
        bubbleEl.style.setProperty("--bubble-p", presence.toFixed(3));
        const geo = bubbleGeometry(stageSizeRef.current.width, stageSizeRef.current.height);
        bubbleEl.style.setProperty("--bubble-r", `${geo.radiusPx.toFixed(2)}px`);
        bubbleEl.dataset.present = presence > 0.001 ? "true" : "false";

        /*
         * Containment. A real globe does not let its contents continue past the
         * glass, and the room's flat paint runs wider than its furniture does —
         * without this, the wall/floor bands would visibly cross the dome and
         * the whole illusion would collapse into "a circle drawn on a picture".
         *
         * So the room is clipped to the glass as the glass forms. It starts on
         * a circle larger than the frame (indistinguishable from no clip) and
         * eases down to exactly the dome's radius, in step with the glass
         * itself. Everything important — both characters, the bed, the window,
         * the furniture — is already far inside that radius; only the endless
         * wallpaper and floor edge meet the rim, which is precisely what the
         * rim of a snow globe does.
         */
        const { width, height } = stageSizeRef.current;
        const escape = Math.hypot(width, height) / 2 * 1.02;
        const ease = presence * presence * (3 - 2 * presence);
        const clipRadius = escape + (geo.radiusPx - escape) * ease;
        surface.style.setProperty(
          "--bubble-clip",
          `circle(${clipRadius.toFixed(1)}px at 50% 50%)`,
        );
        surface.dataset.bubbled = presence > 0.001 ? "true" : "false";
      }

      // Coherent Sky Gradient Colors
      nodes.skyTopStop!.setAttribute("stop-color", auth.skyTop);
      nodes.skyMidStop!.setAttribute("stop-color", auth.skyMid);
      nodes.skyBottomStop!.setAttribute("stop-color", auth.skyBottom);

      // Room and Window ALWAYS remain visible during bedroom story
      setOpacity("room", Math.max(0.92, env.room));
      setOpacity("window", 1);
      setOpacity("bed", 1);

      // Strict Sun vs Moon mutual exclusion + Clouds gated by condition
      setOpacity("sun", auth.sun);
      setOpacity("moon", auth.moon);
      // The moon's path on the water is *made* of moonlight, so it cannot
      // outlive it: it fades with the moon and stays out of a rainy night.
      setOpacity("moonPath", auth.moon * 0.9 * (1 - auth.rain * 0.6));
      setOpacity("cloudA", auth.clouds * 0.55);
      setOpacity("cloudB", auth.clouds * 0.45);
      setOpacity("cloudC", auth.clouds * 0.4);
      setOpacity("cold", auth.coldTint * 0.16);
      setOpacity("lampGlow", auth.lampGlow);

      // Subtle restrained curtain movement
      const curtainSway = reduced ? 0 : Math.sin(time * 0.7) * 2.5;
      nodes.curtainA!.setAttribute(
        "transform",
        `translate(${-env.curtains * 14 + curtainSway} 0)`,
      );
      nodes.curtainB!.setAttribute(
        "transform",
        `translate(${env.curtains * 8 - curtainSway * 0.5} 0)`,
      );
      nodes.curtainC!.setAttribute(
        "transform",
        `translate(${env.curtains * 14 - curtainSway} 0)`,
      );

      // Gentle outdoor cloud drift (only visible when auth.clouds > 0)
      const drift = reduced ? 0 : Math.sin(time * 0.032) * 22;
      nodes.cloudA!.setAttribute("transform", `translate(${drift} 0)`);
      nodes.cloudB!.setAttribute("transform", `translate(${-drift * 0.7} 0)`);
      nodes.cloudC!.setAttribute("transform", `translate(${drift * 0.5} 0)`);

      // True 360-degree 3D bedroom projection (all 4 walls, floor, ceiling, furniture)
      const room3dNode = backSvg.querySelector<SVGGElement>('[data-node="room3d"]');
      const orbitActive = Math.abs(yaw) > 0.5 || Math.abs(orbitRef.current.pitch) > 0.5;
      if (room3dNode) {
        if (orbitActive) {
          const cam3d = createCamera3D(
            yaw,
            orbitRef.current.pitch,
            vb.x + vb.width / 2,
            vb.y + vb.height / 2,
          );
          const quads = buildModernBedroomQuads()
            .map((q) => ({ q, p: projectQuad(q, cam3d) }))
            .filter((item) => item.p.visible)
            .sort((a, b) => b.p.depth - a.p.depth);

          room3dNode.innerHTML = quads
            .map(
              ({ q, p }) =>
                `<path d="${p.d}" fill="${q.fill}" stroke="${q.stroke ?? "none"}" stroke-width="${q.strokeWidth ?? 1}" opacity="${q.opacity ?? 1}" />`,
            )
            .join("");
          room3dNode.setAttribute("opacity", String(clamp(Math.abs(yaw) / 14 + Math.abs(orbitRef.current.pitch) / 6, 0, 1)));
        } else {
          room3dNode.setAttribute("opacity", "0");
        }
      }

      // Subtle parallax offset on distant exterior sky & 3D perspective on North room wall
      const skyParallax = (vb.x - 100) * 0.08 - Math.sin(yawRad) * 95;
      nodes.sun!.setAttribute("transform", `translate(${skyParallax} 0)`);
      nodes.moon!.setAttribute("transform", `translate(${skyParallax} 0)`);
      const northScaleX = clamp(Math.cos(yawRad), 0.12, 1);
      const northOpacity = clamp(Math.cos(yawRad) * 1.35 + 0.15, 0, 1);
      nodes.room!.setAttribute(
        "transform",
        `translate(${(-Math.sin(yawRad) * 520).toFixed(1)} ${(orbitRef.current.pitch * 3.5).toFixed(1)}) scale(${northScaleX.toFixed(3)} 1)`,
      );
      nodes.room!.setAttribute("opacity", String(Math.max(0.92, env.room) * northOpacity));

      // ── Props & Hand Contacts ─────────────────────────────────────────────
      setOpacity("message", env.message);
      setOpacity("photoGlow", env.photoGlow * 0.65);
      setOpacity("quilt", env.quilt);
      setOpacity("quilt-back", env.quilt);
      setOpacity("lantern", env.lantern);
      setOpacity("letter", env.letter);

      // Wooden Footstools for Window Gazing (Cue 42)
      const stoolVis = clamp(env.stools);
      setOpacity("stoolA", stoolVis);
      setOpacity("stoolB", stoolVis);
      nodes.stoolA!.setAttribute("transform", `translate(${frame.a.x} 810)`);
      nodes.stoolB!.setAttribute("transform", `translate(${frame.b.x} 810)`);

      // Notification bubble positioned calmly next to Mochi ONLY in Cue 2
      nodes.message!.setAttribute(
        "transform",
        `translate(${frame.a.x + 115} ${frame.a.y - 235})`,
      );

      // Letter held gently in Mochi's right paw in Cue 1
      const letterHand = worldPoint(frame.a, frame.a.rightX, frame.a.rightY);
      nodes.letter!.setAttribute(
        "transform",
        `translate(${letterHand.x} ${letterHand.y + 4}) rotate(-8)`,
      );

      // Warm lantern held gently by Mochi in Cue 25/26
      nodes.lantern!.setAttribute(
        "transform",
        `translate(${letterHand.x + 6} ${letterHand.y + 18})`,
      );

      // Phone in Yume's paws — BACK of phone faces viewer, screen faces Yume!
      const phonePos = worldPoint(frame.b, -6, -68);
      nodes.phone!.setAttribute(
        "transform",
        `translate(${phonePos.x} ${phonePos.y}) rotate(-10)`,
      );
      setOpacity("phone", env.phone);

      // Open Ring Box held directly between Mochi's paws (Cues 17–18)
      if (env.ringbox > 0.01) {
        const ringHand = worldPoint(
          frame.a,
          (frame.a.leftX + frame.a.rightX) / 2 + 8,
          frame.a.rightY - 6,
        );
        nodes.ringbox!.setAttribute(
          "transform",
          `translate(${ringHand.x} ${ringHand.y})`,
        );
      }
      setOpacity("ringbox", env.ringbox);

      // Direct Hand-to-Hand Gift & Flower Handover (Cues 19–20)
      const handover = clamp(env.giftTransfer);
      const giftStart = worldPoint(frame.a, frame.a.rightX, frame.a.rightY);
      const giftEnd = worldPoint(frame.b, frame.b.leftX, frame.b.leftY);
      const giftX = giftStart.x + (giftEnd.x - giftStart.x) * handover;
      const giftY = giftStart.y + (giftEnd.y - giftStart.y) * handover;

      nodes.gifts!.setAttribute(
        "transform",
        `translate(${giftX} ${giftY - 6})`,
      );
      setOpacity("gifts", env.gifts);

      nodes.flowers!.setAttribute(
        "transform",
        `translate(${giftX + (handover > 0.5 ? 24 : -14)} ${giftY - 10}) rotate(${handover > 0.5 ? -8 : 10})`,
      );
      setOpacity("flowers", env.flowers);

      // Brief Cigarette detail cleanly gripped in Mochi's right paw (Cue 21)
      if (env.cigarette > 0.01) {
        const cigHand = worldPoint(frame.a, frame.a.rightX, frame.a.rightY);
        nodes.cigarette!.setAttribute(
          "transform",
          `translate(${cigHand.x + 8} ${cigHand.y - 6}) rotate(-18)`,
        );
      }
      setOpacity("cigarette", env.cigarette);

      // ── Contact Shadows & Dynamic IK Contacts ─────────────────────────────
      for (const [name, pose] of [
        ["shadowA", frame.a],
        ["shadowB", frame.b],
      ] as const) {
        const isOnBed = pose.y > 885 || Math.abs(pose.rotation) > 20;
        const shadowY = isOnBed ? pose.y + 38 : pose.y + 66;
        const rx = Math.abs(pose.rotation) > 45 ? 95 : 54;
        nodes[name]!.setAttribute(
          "transform",
          `translate(${pose.x} ${shadowY})`,
        );
        nodes[name]!.setAttribute("rx", String(rx));
        /*
         * The gradient supplies the falloff, so opacity only needs to reflect
         * the character's own visibility. Slightly lower on the bed, where the
         * quilt already grounds them and a strong shadow would read as a stain.
         */
        nodes[name]!.setAttribute(
          "opacity",
          String(pose.alpha * (isOnBed ? 0.42 : 0.72)),
        );
      }

      if (frame.action === "lap") {
        // Yume's left paw rests tenderly on Mochi's head resting on her lap
        const headWorld = worldPoint(frame.a, 0, -150);
        const pet = reduced ? 0 : Math.sin(time * 2.8) * 5;
        attachHand(frame.b, "left", headWorld.x + pet, headWorld.y - 16, 1);
      } else if (frame.action === "kiss") {
        attachHand(frame.a, "right", frame.b.x - 12, frame.b.y - 54, 1);
        attachHand(frame.b, "left", frame.a.x + 12, frame.a.y - 54, 1);
      } else if (frame.action === "embrace" || frame.action === "chorus2-7") {
        attachHand(frame.a, "left", frame.b.x - 16, frame.b.y - 44, 1);
        attachHand(frame.a, "right", frame.b.x + 16, frame.b.y - 44, 1);
        attachHand(frame.b, "left", frame.a.x - 16, frame.a.y - 44, 1);
        attachHand(frame.b, "right", frame.a.x + 16, frame.a.y - 44, 1);
      } else if (frame.action === "gifts") {
        attachHand(frame.a, "right", giftX, giftY, 0.9);
        attachHand(frame.b, "left", giftX, giftY, 0.9);
      }

      // Ensure Mochi rests visibly ON TOP OF Yume's lap in Cue 31 ("lap")
      if (frame.action === "lap") {
        if (nodes.stageBears!.lastElementChild !== bearAEl) {
          nodes.stageBears!.appendChild(bearBEl);
          nodes.stageBears!.appendChild(bearAEl);
        }
      } else if (nodes.stageBears!.lastElementChild !== bearBEl) {
        nodes.stageBears!.appendChild(bearAEl);
        nodes.stageBears!.appendChild(bearBEl);
      }

      paintA(frame.a, time, reduced, auth.warmth, yaw);
      paintB(frame.b, time, reduced, auth.warmth, yaw);

      // ── Functional Dressing Table Mirror Reflection ───────────────────────
      // Renders exact real-time mirrored reflections inside #mirror-glass-clip
      for (const [pose, paintFn, wrap] of [
        [frame.a, paintMirrorA, nodes.mirrorWrapA!],
        [frame.b, paintMirrorB, nodes.mirrorWrapB!],
      ] as const) {
        const dist = Math.abs(pose.x - MIRROR_CENTER_X);
        const proximity = clamp(1 - Math.max(0, dist - 75) / 135);
        const vis = proximity * pose.alpha * clamp(1 - env.dreamEnter * 0.4);

        if (vis > 0.01) {
          const mirrorPose = {
            ...pose,
            // If standing facing away from camera into the mirror, mirror reflects their front!
            back: pose.back > 0.5 ? 0 : pose.back,
            alpha: vis * 0.74,
          };
          paintFn(mirrorPose, time, reduced, auth.warmth, -yaw);
          const rx = MIRROR_CENTER_X + (pose.x - MIRROR_CENTER_X) * 0.52;
          const ry = pose.y - 16;
          wrap.setAttribute(
            "transform",
            `translate(${rx} ${ry}) scale(-0.82 0.82) translate(${-pose.x} ${-pose.y})`,
          );
          wrap.setAttribute("opacity", "1");
          wrap.style.visibility = "visible";
        } else {
          wrap.setAttribute("opacity", "0");
          wrap.style.visibility = "hidden";
        }
      }

      // ── Scalloped Fluffy Thought-Cloud Dream Portal (Cues 28–29) ───────────
      // Small floating thought bubbles rise from near Mochi's head into a scalloped fluffy cloud
      // above the characters, keeping both Mochi & Yume visible in the bedroom below.
      const dreamProgress = clamp(env.dreamEnter);
      const thoughtOriginX = frame.a.x + 28;
      const thoughtOriginY = frame.a.y - 230;
      const cloudTargetX = (frame.a.x + frame.b.x) / 2 - 20;
      const cloudTargetY = vb.y + vb.height * 0.31;
      const portalCenterX =
        thoughtOriginX + (cloudTargetX - thoughtOriginX) * Math.min(1, dreamProgress * 1.4);
      const portalCenterY =
        thoughtOriginY + (cloudTargetY - thoughtOriginY) * Math.min(1, dreamProgress * 1.4);

      nodes.thought!.setAttribute(
        "transform",
        `translate(${thoughtOriginX} ${thoughtOriginY}) scale(${0.65 + dreamProgress * 0.45})`,
      );
      setOpacity("thought", env.thought);

      const dreamCloudOpacity = clamp((dreamProgress - 0.12) / 0.35);
      const cloudScale = 0.42 + dreamProgress * 0.68;
      nodes.dreamScene!.setAttribute(
        "transform",
        `translate(${portalCenterX} ${portalCenterY}) scale(${cloudScale})`,
      );
      setOpacity("dreamScene", dreamCloudOpacity);

      // Dream characters sharing an unmistakable affectionate kiss
      const dream = targetFor("kiss");
      dream.a.x = -50;
      dream.a.y = 95;
      dream.a.scale = 0.92;
      dream.a.rotation = 5;
      dream.a.head = 9;
      dream.a.leftX = -52;
      dream.a.leftY = -20;
      dream.a.rightX = 60;
      dream.a.rightY = -48;
      dream.a.closed = 0.88;
      dream.a.smile = 0.95;

      dream.b.x = 50;
      dream.b.y = 95;
      dream.b.scale = 0.92;
      dream.b.rotation = -5;
      dream.b.head = -9;
      dream.b.leftX = -60;
      dream.b.leftY = -48;
      dream.b.rightX = 52;
      dream.b.rightY = -20;
      dream.b.closed = 0.88;
      dream.b.smile = 0.95;

      paintDreamA(dream.a, time, reduced, 0.9);
      paintDreamB(dream.b, time, reduced, 0.9);

      // Update Lyric Caption Tone from Authoritative Weather State
      lyrics.current?.setTone(auth.captionTone);
      lyrics.current?.setVisible(captionsVisibleRef.current);

      // Draw camera-locked Canvas weather & particles
      particles.draw(frame, time, reduced, vb, auth);

      // Compute normalized screen-space safe boxes for Mochi, Yume, Bed, and Window
      const toNorm = (wx: number, wy: number, ww: number, wh: number): SafeBox => ({
        x1: clamp((wx - vb.x) / vb.width, 0, 1),
        y1: clamp((wy - vb.y) / vb.height, 0, 1),
        x2: clamp((wx + ww - vb.x) / vb.width, 0, 1),
        y2: clamp((wy + wh - vb.y) / vb.height, 0, 1),
      });

      // The plushies are the subject and are protected far more strictly than
      // furniture or the window, which are allowed to sit under a caption.
      return [
        { ...toNorm(frame.a.x - 68, frame.a.y - 220, 136, 235), weight: 12 },
        { ...toNorm(frame.b.x - 68, frame.b.y - 220, 136, 235), weight: 12 },
        toNorm(1220, 650, 440, 380), // Bed
        toNorm(400, 130, 710, 460),  // Window
      ];
    }

    const resizeObserver = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect ?? element.getBoundingClientRect();
      stageSizeRef.current = {
        width: Math.max(1, rect.width),
        height: Math.max(1, rect.height),
      };
      controller.renderNow();
    });
    resizeObserver.observe(element);

    const rect = element.getBoundingClientRect();
    stageSizeRef.current = {
      width: Math.max(1, rect.width),
      height: Math.max(1, rect.height),
    };

    const unsubscribe = controller.addRenderer((time) => {
      if (active && film) {
        const safeZones = paint(film.sample(time, reduced), time, false);
        lyrics.current?.paint(time, score, reduced, safeZones);
      } else {
        paint(targetFor("intro"), 0, true);
        lyrics.current?.clear();
      }
    });

    return () => {
      unsubscribe();
      resizeObserver.disconnect();
      film?.dispose();
      particles.dispose();
    };
  }, [controller, score, duration, active, reduced]);

  useEffect(() => {
    lyrics.current?.setVisible(captionsVisible);
  }, [captionsVisible]);

  useEffect(() => {
    // Repaint opening screen immediately when live weather/time arrives
    if (!active) {
      controller.renderNow();
    }
  }, [openingContext, active, controller]);

  function onStagePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 && e.pointerType === "mouse") return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button,label,input,a,[role='dialog']")) return;

    const now = performance.now();
    orbitRef.current.pointerId = e.pointerId;
    orbitRef.current.startX = e.clientX;
    orbitRef.current.startY = e.clientY;
    orbitRef.current.startYaw = orbitRef.current.yaw;
    orbitRef.current.startPitch = orbitRef.current.pitch;
    orbitRef.current.dragging = false;
    orbitRef.current.moved = false;

    window.clearTimeout(gestureRef.current.holdTimer);
    if (active) {
      gestureRef.current.holdTimer = window.setTimeout(() => {
        if (!orbitRef.current.moved) {
          gestureRef.current.fastForward = true;
          controller.setRate(2.0);
          setFastBadge(true);
        }
      }, 220);
    }

    // Track timestamp for double-tap / double-click detection on up
    (e.currentTarget as HTMLDivElement).dataset.downTime = String(now);
  }

  function onStagePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    if (orbitRef.current.pointerId !== e.pointerId) return;
    const dx = e.clientX - orbitRef.current.startX;
    const dy = e.clientY - orbitRef.current.startY;
    if (Math.hypot(dx, dy) > 8) {
      orbitRef.current.moved = true;
      orbitRef.current.dragging = true;
      window.clearTimeout(gestureRef.current.holdTimer);
      orbitRef.current.yaw = orbitRef.current.startYaw + dx * 0.45;
      orbitRef.current.pitch = clamp(orbitRef.current.startPitch + dy * 0.08, -12, 12);
      const deg = Math.round(((orbitRef.current.yaw % 360) + 360) % 360);
      setOrbitHud(deg);
      controller.renderNow();
    }
  }

  function onStagePointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    if (orbitRef.current.pointerId !== e.pointerId) return;
    orbitRef.current.pointerId = -1;
    orbitRef.current.dragging = false;
    window.clearTimeout(gestureRef.current.holdTimer);

    if (gestureRef.current.fastForward) {
      gestureRef.current.fastForward = false;
      controller.setRate(playbackRateRef.current);
      setFastBadge(false);
      return;
    }

    if (orbitRef.current.moved) {
      setOrbitHud(null);
      return;
    }

    if (!active) return;

    // Quick tap/click: check for double-tap / double-click left or right half (-5s / +5s)
    const rect = e.currentTarget.getBoundingClientRect();
    const side: "left" | "right" = e.clientX < rect.left + rect.width / 2 ? "left" : "right";
    const now = performance.now();
    const g = gestureRef.current;

    if (
      g.lastTapSide === side &&
      now - g.lastTapTime < 340 &&
      Math.hypot(e.clientX - g.lastTapX, e.clientY - g.lastTapY) < 56
    ) {
      const delta = side === "left" ? -5 : 5;
      const cur = controller.getSnapshot().time;
      controller.seek(cur + delta);
      setSeekBadge({ side, label: side === "left" ? "-5s" : "+5s", key: now });
      window.setTimeout(() => {
        setSeekBadge((prev) => (prev?.key === now ? null : prev));
      }, 650);
      g.lastTapTime = 0;
      g.lastTapSide = "";
    } else {
      g.lastTapTime = now;
      g.lastTapSide = side;
      g.lastTapX = e.clientX;
      g.lastTapY = e.clientY;
    }
  }

  return (
    <div
      className="cinematic-stage"
      ref={root}
      onPointerDown={onStagePointerDown}
      onPointerMove={onStagePointerMove}
      onPointerUp={onStagePointerUp}
      onPointerCancel={onStagePointerUp}
    >
      <div className="sky-base" aria-hidden="true" />

      <div className="film-surface" aria-hidden="true">
        {/* ── BACK LAYER: EXTERIOR SKY + WALLPAPER + PERSPECTIVE FLOOR ───── */}
        <svg
          ref={svgBack}
          className="art art-back"
          viewBox="0 0 1440 900"
          preserveAspectRatio="none"
        >
          <defs>
            <linearGradient id="sky-grad" x1="0" y1="0" x2="0" y2="1">
              <stop data-node="skyTopStop" offset="0%" stopColor="#14162c" />
              <stop data-node="skyMidStop" offset="52%" stopColor="#2a2344" />
              <stop data-node="skyBottomStop" offset="100%" stopColor="#5b4466" />
            </linearGradient>

            <radialGradient id="moon-halo">
              <stop stopColor="#f8e5b6" stopOpacity="0.34" />
              <stop offset="1" stopColor="#f8e5b6" stopOpacity="0" />
            </radialGradient>

            <radialGradient id="sun-halo">
              <stop stopColor="#ffe7b5" stopOpacity="0.65" />
              <stop offset="1" stopColor="#ffe7b5" stopOpacity="0" />
            </radialGradient>

            <radialGradient id="contact-shadow">
              <stop offset="0%" stopColor="#0b0914" stopOpacity="0.62" />
              <stop offset="46%" stopColor="#0b0914" stopOpacity="0.34" />
              <stop offset="78%" stopColor="#0b0914" stopOpacity="0.10" />
              <stop offset="100%" stopColor="#0b0914" stopOpacity="0" />
            </radialGradient>

            {/*
              Exterior atmosphere. Kept deliberately separate from the room's
              own light: outside is cold, blue and far away, inside is amber.
              Every layer below is tinted from the live sky palette, so a snowy
              night, a clear night and a rainy night all stay coherent.
            */}
            <radialGradient id="moon-limb" cx="0.38" cy="0.34" r="0.78">
              <stop offset="0%" stopColor="#fff8e6" stopOpacity="0.9" />
              <stop offset="55%" stopColor="#f7e8c8" stopOpacity="0" />
              <stop offset="100%" stopColor="#c9b795" stopOpacity="0.55" />
            </radialGradient>

            <linearGradient id="haze-up" gradientUnits="userSpaceOnUse" x1="0" y1="502" x2="0" y2="352">
              <stop offset="0%" stopColor="#8f86b4" stopOpacity="0" />
              <stop offset="50%" stopColor="#9c93c4" stopOpacity="0.14" />
              <stop offset="100%" stopColor="#b3a9d2" stopOpacity="0.26" />
            </linearGradient>

            <linearGradient id="lake-grad" gradientUnits="userSpaceOnUse" x1="0" y1="448" x2="0" y2="534">
              <stop offset="0%" stopColor="#57688f" />
              <stop offset="26%" stopColor="#43517a" />
              <stop offset="100%" stopColor="#232a45" />
            </linearGradient>

            <linearGradient id="far-hill" gradientUnits="userSpaceOnUse" x1="0" y1="360" x2="0" y2="470">
              <stop offset="0%" stopColor="#3b3459" />
              <stop offset="100%" stopColor="#2a2442" />
            </linearGradient>

            <linearGradient id="near-hill" gradientUnits="userSpaceOnUse" x1="0" y1="494" x2="0" y2="580">
              <stop offset="0%" stopColor="#1e1832" />
              <stop offset="100%" stopColor="#0f0b19" />
            </linearGradient>

            <linearGradient id="moon-path" gradientUnits="userSpaceOnUse" x1="0" y1="448" x2="0" y2="534">
              <stop offset="0%" stopColor="#fbebc6" stopOpacity="0.55" />
              <stop offset="100%" stopColor="#fbebc6" stopOpacity="0.05" />
            </linearGradient>

            <radialGradient id="lamp-radial">
              <stop stopColor="#ffd788" stopOpacity="0.45" />
              <stop offset="0.55" stopColor="#f5b868" stopOpacity="0.16" />
              <stop offset="1" stopColor="#f5b868" stopOpacity="0" />
            </radialGradient>

            <radialGradient id="photo-spot">
              <stop stopColor="#ffe7b2" stopOpacity="0.35" />
              <stop offset="1" stopColor="#ffe7b2" stopOpacity="0" />
            </radialGradient>

            {/*
              Damask. A real paper has a motif, a trellis behind it and a stripe
              rhythm; the old pattern was one hairline and a lozenge, which at
              caption distance read as a flat wall. This is a half-drop repeat —
              each row offset by half a tile — so the eye never finds a grid.
            */}
            <pattern id="wallpaper" width="96" height="112" patternUnits="userSpaceOnUse">
              {/* fine vertical stripe, the paper's ground rhythm */}
              <path d="M0 0v112M96 0v112" stroke="#8f7298" strokeWidth="1.4" opacity="0.075" />
              <path d="M48 0v112" stroke="#8f7298" strokeWidth="0.8" opacity="0.05" />
              {/* trellis, very faint, so the motif has something to sit against */}
              <g stroke="#a98cb2" strokeWidth="0.9" opacity="0.05" fill="none">
                <path d="M0 56 L48 0 L96 56 L48 112 Z" />
              </g>
              {/* the motif: a small flowering sprig, half-dropped between rows */}
              <g opacity="0.11">
                <g stroke="#d9bfd2" strokeWidth="1.5" fill="none" strokeLinecap="round">
                  <path d="M48 74v18" />
                  <path d="M48 84q-9-4-11-13" />
                  <path d="M48 80q9-3 11-12" />
                  <path d="M48 92q-7 2-9 9" />
                </g>
                <g fill="#e3cadb">
                  <ellipse cx="36" cy="70" rx="3.1" ry="4.6" transform="rotate(-24 36 70)" />
                  <ellipse cx="60" cy="67" rx="3.1" ry="4.6" transform="rotate(24 60 67)" />
                  <ellipse cx="43" cy="58" rx="2.4" ry="3.6" transform="rotate(-14 43 58)" />
                </g>
                <circle cx="48" cy="73" r="2.1" fill="#efd9e6" />
              </g>
              <g opacity="0.075" transform="translate(48 56)">
                <path d="M0 26 L0 8" stroke="#d9bfd2" strokeWidth="1.2" />
                <path d="M0 16 q7 -3 9 -10" stroke="#d9bfd2" strokeWidth="1.1" fill="none" />
                <ellipse cx="10" cy="5" rx="2.2" ry="3.4" />
              </g>
            </pattern>

            {/*
              Wall light. One lamp on the left, a cold window in the middle:
              the wall is warm and bright toward the nightstand, cool under the
              glass, and drops off in both corners. Painted over the paper.
            */}
            <radialGradient id="wall-light" cx="0.09" cy="0.62" r="0.72">
              <stop offset="0%" stopColor="#c8a08c" stopOpacity="0.26" />
              <stop offset="32%" stopColor="#a98a9c" stopOpacity="0.13" />
              <stop offset="68%" stopColor="#3a2c46" stopOpacity="0" />
            </radialGradient>

            <radialGradient id="wall-corner" cx="0.5" cy="0.42" r="0.78">
              <stop offset="0%" stopColor="#1a1326" stopOpacity="0" />
              <stop offset="62%" stopColor="#1a1326" stopOpacity="0.10" />
              <stop offset="100%" stopColor="#120d1c" stopOpacity="0.42" />
            </radialGradient>

            <linearGradient id="wall-high" gradientUnits="userSpaceOnUse" x1="0" y1="-200" x2="0" y2="900">
              <stop offset="0%" stopColor="#0d0916" stopOpacity="0.42" />
              <stop offset="100%" stopColor="#0d0916" stopOpacity="0" />
            </linearGradient>

            {/*
              A night ceiling. It sits a full step *below* the wall in value —
              light comes from the room, so the plane above the cornice is the
              last thing it reaches. Made brighter than the wall it read as a
              grey lid bolted over the picture.
            */}
            <linearGradient id="ceiling" gradientUnits="userSpaceOnUse" x1="0" y1="-4600" x2="0" y2="40">
              <stop offset="0%" stopColor="#0e0a17" />
              <stop offset="55%" stopColor="#171122" />
              <stop offset="86%" stopColor="#221a2e" />
              {/* The last stop is the wall's own value under the cornice, so the
                  two planes meet without a seam at any camera distance. */}
              <stop offset="100%" stopColor="#2b2236" />
            </linearGradient>

            {/* Cove light: warm at the lamp end of the room, cooling across. */}
            {/* The photograph prints themselves: small landscapes, not flat fields. */}
            <linearGradient id="photo-a" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#3d3358" />
              <stop offset="52%" stopColor="#6b4f6e" />
              <stop offset="100%" stopColor="#a87d80" />
            </linearGradient>
            <linearGradient id="photo-b" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#2f2a4c" />
              <stop offset="100%" stopColor="#6a5478" />
            </linearGradient>
            <linearGradient id="photo-c" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#232a4a" />
              <stop offset="60%" stopColor="#4a4a72" />
              <stop offset="100%" stopColor="#7d6a86" />
            </linearGradient>

            {/* The rug's pile: a broad sheen that rolls from the far edge. */}
            <linearGradient id="rug-light" gradientUnits="userSpaceOnUse" x1="470" y1="890" x2="1200" y2="986">
              <stop offset="0%" stopColor="#7b5f80" stopOpacity="0.55" />
              <stop offset="55%" stopColor="#6a4f70" stopOpacity="0.2" />
              <stop offset="100%" stopColor="#2b1c33" stopOpacity="0.55" />
            </linearGradient>

            <linearGradient id="rug-field" gradientUnits="userSpaceOnUse" x1="500" y1="900" x2="1170" y2="974">
              <stop offset="0%" stopColor="#593f63" stopOpacity="0.9" />
              <stop offset="60%" stopColor="#3a2a46" stopOpacity="0.6" />
              <stop offset="100%" stopColor="#241a2d" stopOpacity="0.8" />
            </linearGradient>

            <linearGradient id="rug-sheen" gradientUnits="userSpaceOnUse" x1="835" y1="874" x2="835" y2="990">
              <stop offset="0%" stopColor="#0b0714" stopOpacity="0.34" />
              <stop offset="46%" stopColor="#0b0714" stopOpacity="0" />
              <stop offset="78%" stopColor="#d3b0c2" stopOpacity="0.10" />
              <stop offset="100%" stopColor="#d3b0c2" stopOpacity="0" />
            </linearGradient>

            <linearGradient id="cove-wash" gradientUnits="userSpaceOnUse" x1="0" y1="92" x2="0" y2="452">
              <stop offset="0%" stopColor="#f7d9a6" stopOpacity="0.13" />
              <stop offset="34%" stopColor="#e8b98c" stopOpacity="0.05" />
              <stop offset="100%" stopColor="#f7d9a6" stopOpacity="0" />
            </linearGradient>

            <linearGradient id="shelf-wood" gradientUnits="userSpaceOnUse" x1="1680" y1="470" x2="1830" y2="470">
              <stop offset="0%" stopColor="#5a3a23" />
              <stop offset="55%" stopColor="#452a19" />
              <stop offset="100%" stopColor="#2e1b10" />
            </linearGradient>

            <linearGradient id="wainscot" gradientUnits="userSpaceOnUse" x1="0" y1="656" x2="0" y2="804">
              <stop offset="0%" stopColor="#2f2540" />
              <stop offset="100%" stopColor="#211a2f" />
            </linearGradient>

            <linearGradient id="floor-sheen" gradientUnits="userSpaceOnUse" x1="0" y1="838" x2="0" y2="1500">
              <stop offset="0%" stopColor="#a98a9c" stopOpacity="0.12" />
              <stop offset="38%" stopColor="#a98a9c" stopOpacity="0.03" />
              <stop offset="100%" stopColor="#0b0714" stopOpacity="0.4" />
            </linearGradient>

            <linearGradient id="wood-floor" gradientUnits="userSpaceOnUse" x1="0" y1="838" x2="0" y2="1838">
              <stop offset="0%" stopColor="#2f2433" />
              <stop offset="100%" stopColor="#1e1724" />
            </linearGradient>

            {/* 3 Persistent Window Bay Cutouts exposing exterior sky & Canvas weather */}
            <mask
              id="room-cutout"
              maskUnits="userSpaceOnUse"
              x="-2000"
              y="-2600"
              width="6000"
              height="6000"
            >
              <rect x="-2000" y="-2600" width="6000" height="6000" fill="white" />
              <rect x="420" y="148" width="210" height="414" rx="24" fill="black" />
              <rect x="650" y="148" width="210" height="414" rx="24" fill="black" />
              <rect x="880" y="148" width="210" height="414" rx="24" fill="black" />
            </mask>
          </defs>

          {/*
            ── THE VIEW OUTSIDE ────────────────────────────────────────────────
            The window used to open onto two flat bands of hill. This is a painted
            landscape with real depth, composed to the strip the panes actually
            expose (y 148–562) and to the film's own camera, which frames roughly
            x 280–1160:

              sky and haze → moon and its halo → far ridge → forested shore →
              the lake and the moon's broken path → near bank, cottage, ruin

            The tonal rule is what makes it read as a window: everything outside
            sits a value *below* the room's wall, and the only warm note in the
            whole view is the cottage window. The valley is dark and blue, the
            room amber — two different worlds with glass between them.
          */}
          <rect x="-1200" y="-600" width="4600" height="2200" fill="url(#sky-grad)" />

          {/*
            The moon. High enough to sit in the upper pane, and clear of the
            mullions at x 525 / 755 / 985 and y 352 so the frame never slices it.
            The halo does most of the work: a real moon is small, its light is
            enormous.
          */}
          <g data-node="moon">
            <circle cx="700" cy="208" r="255" fill="url(#moon-halo)" />
            <circle cx="700" cy="208" r="126" fill="url(#moon-halo)" />
            <circle cx="700" cy="208" r="72" fill="#f9efd6" opacity="0.13" />
            <circle cx="700" cy="208" r="35" fill="#fdf4de" />
            <circle cx="700" cy="208" r="35" fill="url(#moon-limb)" />
            {/* Maria — the faint grey plains that make a moon a moon. */}
            <g fill="#cdb995" opacity="0.45">
              <ellipse cx="690" cy="199" rx="9" ry="6" />
              <ellipse cx="707" cy="212" rx="7" ry="5" />
              <ellipse cx="695" cy="221" rx="5" ry="4" />
              <ellipse cx="711" cy="199" rx="4" ry="3" />
            </g>
          </g>

          {/* Sun & Angled Sunbeams (mutually exclusive with Moon) */}
          <g data-node="sun" opacity="0">
            <circle cx="535" cy="265" r="240" fill="url(#sun-halo)" />
            <circle cx="535" cy="265" r="46" fill="#fae0ad" />
            <path
              d="M500 315 L395 570 M535 320 V590 M570 314 L675 570"
              stroke="#ffe7b8"
              strokeWidth="20"
              opacity="0.14"
            />
          </g>

          {/* Coherent Exterior Clouds (visible ONLY when cloudy/rainy) */}
          <g data-node="cloudA" fill="#b8a8ca" opacity="0">
            <path d="M450 285c-24-1-28-24-7-31c-4-24 26-36 41-17c20-27 52-11 50 13c32-1 36 33 9 35Z" />
          </g>
          <g data-node="cloudB" fill="#cbb9d6" opacity="0">
            <path d="M720 330c-24 0-27-24-6-30c-2-25 28-34 42-15c19-25 51-9 49 11c29 0 33 34 8 34Z" />
          </g>
          <g data-node="cloudC" fill="#b4a3c7" opacity="0">
            <path d="M935 270c-22-1-25-22-6-28c-4-22 24-33 37-16c18-24 47-10 45 12c29-1 33 30 8 32Z" />
          </g>

          {/*
            ── LAND, BACK TO FRONT ───────────────────────────────────────────

            Four planes, each a step darker than the one behind it. That gradient
            is the whole illusion of depth: at this scale nothing else carries it
            as cheaply or as convincingly.
          */}
          <path
            d="M100 404 Q240 372 380 392 Q520 412 660 380 Q800 348 940 384 Q1080 418 1220 384
               Q1300 366 1400 376 V620 H100 Z"
            fill="url(#far-hill)"
          />
          {/* A thread of cold light along the crest — the sky, catching snow. */}
          <path
            d="M100 404 Q240 372 380 392 Q520 412 660 380 Q800 348 940 384 Q1080 418 1220 384
               Q1300 366 1400 376"
            fill="none"
            stroke="#8b83b3"
            strokeWidth="2.2"
            opacity="0.5"
          />

          {/*
            The far shore. A forest at this distance is a silhouette, not a row of
            trees: one dark mass with an irregular crown. Where its foot meets the
            water the two darks are almost equal — that soft edge is what makes
            the water look like water rather than a blue stripe.
          */}
          <path
            d="M100 452 Q140 440 176 448 Q208 428 244 444 Q278 432 312 446 Q348 434 384 448
               Q420 438 456 450 Q492 440 528 450 Q564 441 600 451 Q636 442 672 450
               Q708 440 744 449 Q780 439 816 448 Q852 438 888 447 Q924 437 960 448
               Q996 440 1032 450 Q1068 441 1104 449 Q1140 439 1176 448 Q1212 438 1248 447
               Q1284 439 1320 449 Q1360 441 1400 447 V600 H100 Z"
            fill="#1d1833"
          />
          {/* A few crowns lifting clear of the mass, so the edge is never a saw. */}
          <g fill="#1d1833">
            <path d="M296 442 L306 412 L316 442 Z" />
            <path d="M332 446 L342 420 L352 446 Z" />
            <path d="M686 446 L695 418 L704 446 Z" />
            <path d="M902 442 L911 414 L920 442 Z" />
            <path d="M938 444 L947 422 L956 444 Z" />
            <path d="M1178 444 L1187 418 L1196 444 Z" />
          </g>

          {/*
            The lake. Nothing reflects a sky more literally than still water, so
            its top edge takes the sky's own light and it darkens as it comes
            forward — the inverse of the land, which darkens going back.
          */}
          <path d="M100 448 H1400 V534 H100 Z" fill="url(#lake-grad)" />
          <g data-node="moonPath">
            {/*
              The moon's path. Water is never a mirror: it breaks the light into
              short dashes. Authored as a stack of soft ellipses that widen and
              thin as they approach, so it shimmers instead of stepping.

              Its vertical extent is confined to the band between the shore (452)
              and the near bank (516) — the only water the pane actually shows.
            */}
            <g fill="url(#moon-path)">
              <ellipse cx="700" cy="454" rx="9" ry="1.2" />
              <ellipse cx="699" cy="459" rx="13" ry="1.4" />
              <ellipse cx="699" cy="465" rx="18" ry="1.6" />
              <ellipse cx="698" cy="472" rx="24" ry="1.9" />
              <ellipse cx="697" cy="480" rx="31" ry="2.2" />
              <ellipse cx="696" cy="489" rx="39" ry="2.6" />
              <ellipse cx="694" cy="499" rx="48" ry="3" />
              <ellipse cx="692" cy="511" rx="58" ry="3.5" />
            </g>
            {/* Broken highlights riding the path — this is what reads as water. */}
            <g fill="#fbebc6" opacity="0.34">
              <rect x="693" y="462" width="12" height="1.2" rx="0.6" />
              <rect x="706" y="470" width="9" height="1.3" rx="0.65" />
              <rect x="684" y="479" width="16" height="1.4" rx="0.7" />
              <rect x="712" y="487" width="12" height="1.5" rx="0.75" />
              <rect x="676" y="497" width="20" height="1.7" rx="0.85" />
              <rect x="722" y="505" width="16" height="1.8" rx="0.9" />
              <rect x="662" y="514" width="26" height="2" rx="1" />
            </g>
            {/* Still-water ripples either side of the path: thin, cool, quiet. */}
            <g stroke="#8e97be" strokeWidth="1" opacity="0.16" fill="none">
              <path d="M240 462 H340 M500 470 H600 M880 466 H980 M1100 474 H1200" />
              <path d="M290 490 H390 M820 486 H920 M1160 496 H1260" />
              <path d="M410 514 H530 M940 512 H1060" />
            </g>
            {/* The cottage light reaching the water — one warm stroke, held back. */}
            <g fill="#f6c983" opacity="0.14">
              <ellipse cx="914" cy="514" rx="14" ry="2" />
              <ellipse cx="914" cy="521" rx="24" ry="2.4" />
              <ellipse cx="914" cy="529" rx="38" ry="3" />
            </g>
          </g>

          {/*
            Near bank. The darkest thing outside, which is what puts the lake
            back. It overlaps the water's foot so the two landmasses are one
            continuous shore rather than stacked bands.
          */}
          <path
            d="M100 512 Q230 498 350 510 Q480 524 610 508 Q750 492 880 512 Q1010 532 1140 514
               Q1260 498 1400 512 V700 H100 Z"
            fill="url(#near-hill)"
          />
          {/* Bank grass catching a little of the moon. */}
          <path
            d="M100 512 Q230 498 350 510 Q480 524 610 508 Q750 492 880 512 Q1010 532 1140 514
               Q1260 498 1400 512"
            fill="none"
            stroke="#6f6690"
            strokeWidth="1.5"
            opacity="0.36"
          />

          {/*
            Firs. Layered tiers rather than one triangle — a fir reads by its
            stacked silhouette, and at this size that is all there is to read.
            Placed to frame the lake, never to fence it off.
          */}
          <g fill="#120e1e">
            <path d="M214 524 L224 482 L234 524 Z" />
            <path d="M209 504 L224 466 L239 504 Z" />
            <path d="M203 484 L224 448 L245 484 Z" />
            <rect x="221" y="518" width="5" height="14" />
            <path d="M266 530 L279 490 L292 530 Z" />
            <path d="M262 510 L279 474 L296 510 Z" />
            <path d="M258 492 L279 458 L300 492 Z" />
            <rect x="276" y="524" width="5" height="16" />
            <path d="M1188 526 L1201 486 L1214 526 Z" />
            <path d="M1184 506 L1201 470 L1218 506 Z" />
            <path d="M1180 488 L1201 454 L1222 488 Z" />
            <rect x="1198" y="520" width="5" height="16" />
            <path d="M1246 528 L1258 494 L1270 528 Z" />
            <path d="M1242 510 L1258 476 L1274 510 Z" />
            <path d="M1238 492 L1258 458 L1278 492 Z" />
            <rect x="1255" y="522" width="5" height="14" />
          </g>
          {/* Snow held on the north faces. */}
          <g stroke="#6f6690" strokeWidth="1.3" opacity="0.3" fill="none">
            <path d="M209 504 L224 470 M203 484 L222 452" />
            <path d="M1184 506 L1201 474 M1180 488 L1200 456" />
          </g>

          {/*
            The cottage, on the near bank clear of the curtains and the mullions.
            One lit window is the only warm thing in the entire view, and the only
            evidence that anyone lives out here.
          */}
          <g>
            <rect x="884" y="500" width="52" height="28" fill="#221a30" />
            <path d="M876 502 L910 478 L944 502 Z" fill="#161022" />
            <rect x="938" y="484" width="6" height="16" fill="#2a2140" />
            <rect x="908" y="509" width="12" height="12" fill="#f8cf8b" />
            <circle cx="914" cy="515" r="21" fill="#f5c37c" opacity="0.10" />
            <rect x="892" y="512" width="8" height="9" fill="#140f1f" />
            {/* smoke, held to a single quiet thread */}
            <path
              d="M941 480 Q936 468 941 458 Q946 448 941 438"
              fill="none"
              stroke="#6a6489"
              strokeWidth="1.6"
              opacity="0.28"
              strokeLinecap="round"
            />
          </g>

          {/*
            A ruined stone arch on the far side of the water. It is small, it is
            almost black, and it is the sort of thing a valley like this would
            actually keep — one more plane, one more sign of age.
          */}
          <g fill="#171226">
            <path d="M1046 512 V488 Q1062 474 1078 488 V512 H1068 V492 Q1062 486 1056 492 V512 Z" />
            <rect x="1040" y="508" width="44" height="5" rx="1.5" />
            <path d="M1084 512 V498 Q1090 492 1096 498 V512 Z" />
          </g>

          {/*
            Low haze on the horizon, drawn *in front of* the land. A cold night
            does exactly this to distance: the far edge goes soft while the near
            bank stays hard.
          */}
          <rect x="100" y="352" width="1300" height="150" fill="url(#haze-up)" pointerEvents="none" />

          {/* Bedroom Back Wall + Wainscoting + Perspective Wooden Floor */}
          <g data-node="room3d" opacity="0" />
          <g data-node="room">
            <g mask="url(#room-cutout)">
              <rect x="-3000" y="-9000" width="6800" height="9835" fill="#362c45" />
              <rect x="-3000" y="-9000" width="6800" height="9835" fill="url(#wallpaper)" />

              {/*
                The wall's own light. A room lit by one lamp is never evenly lit:
                the wall brightens toward the lamp, cools and drops away in the
                corners, and darkens under the ceiling. These three gradients are
                what stop the back wall reading as a flat purple panel.

                They are painted *over* the paper, so the damask stays legible
                where the light is strongest and sinks into shadow where it is
                not — which is exactly how a real wall behaves.
              */}
              <rect x="-3000" y="-9000" width="6800" height="9835" fill="url(#wall-light)" />
              <rect x="-3000" y="-9000" width="6800" height="9835" fill="url(#wall-corner)" />
              <rect x="-3000" y="-9000" width="6800" height="9860" fill="url(#wall-high)" />

              {/*
                Chair rail and panel moulding. A wainscot wall is built, not
                painted: there is a rail you could put a glass on, a darker field
                under it, and shallow shadow lines where each panel meets. The
                rail used to be a single 4px stroke at 55% — which read as a
                scratch across the wall rather than as carpentry.
              */}
              <rect x="-1200" y="656" width="4600" height="148" fill="url(#wainscot)" />
              {/* panel shadows, one per bay, running the width of the wall */}
              {[-1020, -760, -500, -240, 20, 280, 540, 800, 1060, 1320, 1580, 1840, 2100, 2360].map((px) => (
                <g key={px}>
                  <rect
                    x={px}
                    y="672"
                    width="222"
                    height="116"
                    rx="3"
                    fill="none"
                    stroke="#20182c"
                    strokeWidth="2"
                    opacity="0.35"
                  />
                  <rect
                    x={px + 2}
                    y="674"
                    width="218"
                    height="112"
                    rx="2"
                    fill="none"
                    stroke="#6c5573"
                    strokeWidth="1.2"
                    opacity="0.28"
                  />
                </g>
              ))}
              {/* the rail itself: a lit top edge over a shadowed underside */}
              <rect x="-1200" y="648" width="4600" height="10" fill="#7b6183" />
              <rect x="-1200" y="658" width="4600" height="6" fill="#20182c" opacity="0.5" />
              <path d="M-1200 648.5 H3400" stroke="#a4879f" strokeWidth="1.2" opacity="0.5" />
            </g>

            {/*
              ── CEILING AND CORNICE ──────────────────────────────────────────
              The film's camera is almost level, so the ceiling is only ever a
              band across the top — but a room *without* one is a wall that
              carries on for ever, which is exactly what the top of the frame
              used to be. A plaster cornice and a picture rail below it give the
              room a lid and give the frame a piece of architecture to sit under.
            */}
            {/* the ceiling sits just inside the top of frame, so it reads as a lid */}
            <rect x="-3000" y="-9000" width="6800" height="9046" fill="url(#ceiling)" />
            {/* cornice: stepped mouldings, catching the room's light from below */}
            <rect x="-1200" y="34" width="4600" height="34" fill="#40314f" />
            <rect x="-1200" y="68" width="4600" height="20" fill="#33273f" />
            <rect x="-1200" y="88" width="4600" height="10" fill="#241b31" />
            <path d="M-1200 34 H3400" stroke="#9a86ad" strokeWidth="2.8" opacity="0.5" />
            <path d="M-1200 92 H3400" stroke="#c0a9c9" strokeWidth="1.4" opacity="0.24" />
            {/* picture rail below the cornice — thin, and what a real wall has */}
            <rect x="-1200" y="102" width="4600" height="6" fill="#4d3c5e" />
            <path d="M-1200 102 H3400" stroke="#a48fb3" strokeWidth="1.2" opacity="0.3" />
            {/* The join, treated as what it is: a shadow gap under a lit cornice. */}
            <rect x="-1200" y="30" width="4600" height="10" fill="#0b0714" opacity="0.45" />

            {/*
              ── COVE LIGHT ───────────────────────────────────────────────────
              A hidden strip behind the cornice, washing the top of the wall.
              This is the one piece of "fancy" the room gets: it is what a
              well-built room does at night, it costs a gradient, and — unlike a
              pendant — it can never hang in front of a line of lyrics.
            */}
            <rect x="-1200" y="92" width="4600" height="360" fill="url(#cove-wash)" />
            <rect x="-1200" y="92" width="4600" height="3" fill="#f7d9a6" opacity="0.22" />

            {/* Baseboard trim separating Wall & Floor — a skirting with a shadow */}
            <rect x="-1200" y="804" width="4600" height="30" fill="#4b384e" />
            <path d="M-1200 806 H3400" stroke="#a1849b" strokeWidth="2.4" opacity="0.5" />
            <rect x="-1200" y="830" width="4600" height="10" fill="#120d1c" opacity="0.55" />

            {/*
              Perspective Wooden Floor.

              Plank seams converge toward a vanishing point on the room's centre
              line, and the floor darkens away from the window light while the
              lamp's pool stays warm in front of the nightstand. The old floor was
              three evenly-spaced horizontal rules, which is the one thing a plank
              floor never does.
            */}
            <rect x="-1200" y="838" width="4600" height="2400" fill="url(#wood-floor)" />
            <rect x="-1200" y="838" width="4600" height="2400" fill="url(#floor-sheen)" />
            {[-400, -150, 100, 320, 520, 720, 920, 1120, 1340, 1580, 1840, 2100].map(
              (fx) => (
                <g key={fx}>
                  {/* the seam, and the light catching its far edge */}
                  <line
                    x1={fx}
                    y1="838"
                    x2={fx + (fx - 840) * 0.48}
                    y2="1320"
                    stroke="#150f1d"
                    strokeWidth="2.2"
                    opacity="0.5"
                  />
                  <line
                    x1={fx + 2.4}
                    y1="838"
                    x2={fx + 2.4 + (fx - 840) * 0.48}
                    y2="1320"
                    stroke="#6a5069"
                    strokeWidth="1"
                    opacity="0.22"
                  />
                </g>
              ),
            )}
            {/* Board ends, spaced by perspective rather than by a ruler. */}
            <g stroke="#150f1d" strokeWidth="1.4" opacity="0.34">
              <path d="M-1200 878 H3400 M-1200 924 H3400 M-1200 984 H3400 M-1200 1058 H3400 M-1200 1152 H3400" />
            </g>
            <g stroke="#6a5069" strokeWidth="0.9" opacity="0.16">
              <path d="M-1200 880.5 H3400 M-1200 926.5 H3400 M-1200 986.5 H3400 M-1200 1060.5 H3400" />
            </g>

            {/*
              The rug. It used to be one flat lavender ellipse with a dashed
              ring, which is what a placeholder looks like. A woven rug is read
              from its bands: a deep border, two hairlines inside it, a field,
              and then a pile that catches light along the near edge and sinks
              into shadow at the far one — because a rug on a floor is a
              *gradient*, not a fill.
            */}
            <g>
              {/* contact shadow under the whole thing */}
              <ellipse cx="835" cy="944" rx="378" ry="62" fill="#0b0714" opacity="0.4" />
              {/* outer band */}
              <ellipse cx="835" cy="932" rx="366" ry="59" fill="#543d5d" />
              <ellipse cx="835" cy="932" rx="366" ry="59" fill="url(#rug-light)" />
              {/* border hairlines */}
              <ellipse cx="835" cy="932" rx="352" ry="54" fill="none" stroke="#c8a6b8" strokeWidth="2" opacity="0.5" />
              <ellipse cx="835" cy="932" rx="342" ry="50" fill="none" stroke="#8d6f92" strokeWidth="1.4" opacity="0.55" />
              {/* field */}
              <ellipse cx="835" cy="932" rx="330" ry="45" fill="#453250" />
              <ellipse cx="835" cy="932" rx="330" ry="45" fill="url(#rug-field)" />
              {/* inner medallion, drawn as a ring of small diamonds */}
              <ellipse cx="835" cy="932" rx="286" ry="36" fill="none" stroke="#a3809f" strokeWidth="1.2" strokeDasharray="2 9" opacity="0.5" />
              <g fill="#b18fa8" opacity="0.42">
                {[-240, -160, -80, 0, 80, 160, 240].map((dx) => (
                  <path
                    key={dx}
                    d={`M${835 + dx} 926 l7 6 l-7 6 l-7 -6 Z`}
                  />
                ))}
              </g>
              {/* pile: the near edge catches the room light, the far edge does not */}
              <ellipse cx="835" cy="932" rx="366" ry="59" fill="url(#rug-sheen)" />
              {/* fringe on the two short ends */}
              <g stroke="#a8889e" strokeWidth="1.6" opacity="0.4" strokeLinecap="round">
                <path d="M472 928 l-14 4 M477 936 l-15 3 M483 943 l-14 2" />
                <path d="M1198 928 l14 4 M1193 936 l15 3 M1187 943 l14 2" />
              </g>
            </g>

            {/* Bedside Nightstand, Glowing Warm Lamp, Books & Plant (Left Cozy Zone) */}
            <g transform="translate(80 610)">
              {/* Nightstand floor shadow */}
              <ellipse cx="95" cy="285" rx="85" ry="12" fill="#0d0a16" opacity="0.45" />
              {/* Wooden Nightstand body */}
              <rect x="20" y="70" width="150" height="185" rx="6" fill="#462b1c" stroke="#2d1a0f" strokeWidth="2" />
              <rect x="32" y="88" width="126" height="62" rx="4" fill="#593825" stroke="#2d1a0f" strokeWidth="1.4" />
              <rect x="32" y="162" width="126" height="72" rx="4" fill="#593825" stroke="#2d1a0f" strokeWidth="1.4" />
              <circle cx="95" cy="119" r="5" fill="#d9b26f" />
              <circle cx="95" cy="198" r="5" fill="#d9b26f" />
              {/* Legs */}
              <rect x="28" y="255" width="14" height="28" fill="#351f13" />
              <rect x="148" y="255" width="14" height="28" fill="#351f13" />
              {/* Warm Bedside Lamp */}
              <g data-node="lampGlow">
                <circle cx="72" cy="-22" r="245" fill="url(#lamp-radial)" />
              </g>
              <rect x="58" y="24" width="28" height="46" rx="6" fill="#c79e8d" />
              <path d="M36 26 L52 -24 H92 L108 26 Z" fill="#f2d6ab" stroke="#a67c5c" strokeWidth="1.6" />
              {/* Stacked Books & Mug */}
              <rect x="115" y="54" width="46" height="16" rx="2" fill="#7d5c78" />
              <rect x="118" y="40" width="42" height="14" rx="2" fill="#a87d76" />
              <rect x="130" y="22" width="16" height="18" rx="3" fill="#ebd9cc" />
            </g>

            {/* Lived-in Floor Cushion & Handwritten Book near Left Window */}
            <g transform="translate(275 885)">
              <ellipse cx="0" cy="24" rx="48" ry="12" fill="#110e1d" opacity="0.36" />
              <ellipse cx="0" cy="14" rx="46" ry="16" fill="#6b4f70" stroke="#98769b" strokeWidth="1.5" />
              <path d="M-24 12 Q0 4 24 12" fill="none" stroke="#b697b9" strokeWidth="1.4" opacity="0.5" />
              <rect x="-16" y="26" width="38" height="14" rx="2" transform="rotate(-8)" fill="#ede0cf" stroke="#9d8585" strokeWidth="1.2" />
            </g>

            {/*
              ── THE MEMORY WALL ────────────────────────────────────────────────
              Three photographs, hung as people actually hang them: two on a level
              with a third a little high, close enough that they read as one
              group. Each carries a lamp-lit mat, a proper frame with a bevel, and
              a photograph that is a *scene* — a pair of teddies in a landscape —
              rather than two circles on a rectangle.
            */}
            <g transform="translate(1365 385)">
              <circle data-node="photoGlow" cx="145" cy="55" r="165" fill="url(#photo-spot)" opacity="0" />

              {/* Frame 1: the two of them, cheek to cheek, on a violet evening */}
              <g transform="translate(0 12) rotate(-2.5)">
                <rect x="-3" y="-3" width="84" height="96" rx="3" fill="#2b1a12" opacity="0.55" />
                <rect width="78" height="90" rx="2.5" fill="#f3e6da" stroke="#8a5f45" strokeWidth="3" />
                <rect x="2.5" y="2.5" width="73" height="85" rx="1.5" fill="none" stroke="#d8c3b0" strokeWidth="1" />
                <rect x="8" y="8" width="62" height="62" fill="url(#photo-a)" />
                {/* two heads, catching the print's warm light */}
                <g>
                  <ellipse cx="28" cy="40" rx="11.5" ry="12" fill="#d9ab7c" />
                  <ellipse cx="23" cy="29" rx="4.2" ry="4.2" fill="#d9ab7c" />
                  <ellipse cx="33" cy="29" rx="4.2" ry="4.2" fill="#d9ab7c" />
                  <ellipse cx="50" cy="41" rx="11.5" ry="12" fill="#c8a8d4" />
                  <ellipse cx="45" cy="30" rx="4.2" ry="4.2" fill="#c8a8d4" />
                  <ellipse cx="55" cy="30" rx="4.2" ry="4.2" fill="#c8a8d4" />
                  <circle cx="25" cy="38" r="1.5" fill="#3a2a2a" />
                  <circle cx="32" cy="38" r="1.5" fill="#3a2a2a" />
                  <circle cx="47" cy="39" r="1.5" fill="#3a2a2a" />
                  <circle cx="54" cy="39" r="1.5" fill="#3a2a2a" />
                  <path d="M26 45 q3 2.5 6 0 M48 46 q3 2.5 6 0" stroke="#5b4038" strokeWidth="1.2" fill="none" strokeLinecap="round" />
                </g>
                <path d="M8 62 h62 v8 H8 Z" fill="#f7efe6" opacity="0.35" />
              </g>

              {/* Frame 2: the oval brass miniature — a kiss, in gold leaf */}
              <g transform="translate(112 0)">
                <ellipse cx="38" cy="48" rx="36" ry="44" fill="#3a2a1c" opacity="0.45" />
                <ellipse cx="38" cy="45" rx="34" ry="42" fill="#523b5e" stroke="#d2a95f" strokeWidth="3.4" />
                <ellipse cx="38" cy="45" rx="28" ry="36" fill="none" stroke="#f0d79c" strokeWidth="0.9" opacity="0.6" />
                <ellipse cx="38" cy="45" rx="27" ry="35" fill="url(#photo-b)" />
                <ellipse cx="29" cy="44" rx="9.5" ry="10.5" fill="#dcae80" />
                <ellipse cx="47" cy="44" rx="9.5" ry="10.5" fill="#cbaad6" />
                <path d="M36 27 q-4-6-7.5-1 q-1.5 4.5 7.5 10 q9-5.5 7.5-10 q-3.5-5-7.5 1" fill="#e59cb4" />
                <path d="M24 52 q4 3 8 0 M44 52 q4 3 8 0" stroke="#5b4038" strokeWidth="1.1" fill="none" strokeLinecap="round" />
                <circle cx="26" cy="41" r="1.3" fill="#3a2a2a" />
                <circle cx="32" cy="41" r="1.3" fill="#3a2a2a" />
                <circle cx="44" cy="41" r="1.3" fill="#3a2a2a" />
                <circle cx="50" cy="41" r="1.3" fill="#3a2a2a" />
              </g>

              {/* Frame 3: a small square — the two of them under a shared sky */}
              <g transform="translate(208 22) rotate(2)">
                <rect x="-2.5" y="-2.5" width="76" height="74" fill="#241812" opacity="0.5" />
                <rect width="71" height="69" rx="2" fill="#f1e4d6" stroke="#6b4630" strokeWidth="3" />
                <rect x="7" y="7" width="57" height="55" fill="url(#photo-c)" />
                <g>
                  <ellipse cx="27" cy="40" rx="10" ry="12" fill="#d9ab7c" />
                  <ellipse cx="44" cy="40" rx="10" ry="12" fill="#c8a8d4" />
                  <circle cx="24" cy="38" r="1.4" fill="#3a2a2a" />
                  <circle cx="30" cy="38" r="1.4" fill="#3a2a2a" />
                  <circle cx="41" cy="38" r="1.4" fill="#3a2a2a" />
                  <circle cx="47" cy="38" r="1.4" fill="#3a2a2a" />
                  <path d="M24 45 q3 2.4 6 0 M41 45 q3 2.4 6 0" stroke="#5b4038" strokeWidth="1.1" fill="none" strokeLinecap="round" />
                  <path d="M20 52 q7 -4 14 0 M37 52 q7 -4 14 0" stroke="#8d6f92" strokeWidth="1.2" fill="none" opacity="0.7" />
                </g>
              </g>

              {/* picture wire and nails, so the group hangs rather than floats */}
              <g stroke="#2a2033" strokeWidth="1" opacity="0.5" fill="none">
                <path d="M42 -14 L39 8 M42 -14 L45 8" />
                <path d="M150 -22 L150 -4" />
                <path d="M243 0 L243 20" />
              </g>
              <g fill="#5d4869">
                <circle cx="42" cy="-14" r="1.8" />
                <circle cx="150" cy="-22" r="1.8" />
                <circle cx="243" cy="0" r="1.8" />
              </g>
            </g>

            {/*
              The bookcase. It used to be a brown rectangle with six books, which
              is why it read as a prop rather than as furniture: no cornice, no
              shadow inside the carcass, no rhythm in the spines. Real shelves are
              mostly about the *gaps* — books leaning, a stack laid flat, a gap
              left empty because someone took a book out.
            */}
            <g transform="translate(1680 470)">
              {/* floor contact */}
              <ellipse cx="72" cy="366" rx="86" ry="10" fill="#0b0714" opacity="0.45" />
              {/* carcass, with its own lit left edge and shadowed right */}
              <rect x="0" y="0" width="150" height="366" rx="3" fill="#402819" />
              <rect x="0" y="0" width="150" height="366" rx="3" fill="url(#shelf-wood)" />
              <rect x="142" y="4" width="8" height="358" fill="#1d1109" opacity="0.5" />
              {/* cornice */}
              <rect x="-7" y="-14" width="164" height="18" rx="3" fill="#4b2f1d" stroke="#23140b" strokeWidth="1.4" />
              <rect x="-4" y="-11" width="158" height="4" fill="#8a5c3a" opacity="0.5" />
              {/* carcass sides */}
              <rect x="0" y="4" width="7" height="358" fill="#593a24" />
              <rect x="143" y="4" width="7" height="358" fill="#311e11" />

              {/* four bays; the top one holds the books, the rest are lived-in */}
              <rect x="7" y="8" width="136" height="84" fill="#1b1009" />
              <rect x="7" y="98" width="136" height="84" fill="#1b1009" />
              <rect x="7" y="188" width="136" height="84" fill="#1b1009" />
              <rect x="7" y="278" width="136" height="80" fill="#1b1009" />
              {/* shelf boards, lit along the front edge */}
              <g fill="#4b2f1d">
                <rect x="7" y="88" width="136" height="10" />
                <rect x="7" y="178" width="136" height="10" />
                <rect x="7" y="268" width="136" height="10" />
              </g>
              <g fill="#8a5c3a" opacity="0.45">
                <rect x="7" y="88" width="136" height="2.5" />
                <rect x="7" y="178" width="136" height="2.5" />
                <rect x="7" y="268" width="136" height="2.5" />
              </g>

              {/* bay 1 — upright spines with gilt bands and one leaning book */}
              <g>
                <rect x="16" y="20" width="13" height="68" rx="1.5" fill="#8d667e" />
                <rect x="16" y="30" width="13" height="2" fill="#e0c3a0" opacity="0.55" />
                <rect x="16" y="76" width="13" height="2" fill="#e0c3a0" opacity="0.4" />
                <rect x="31" y="26" width="15" height="62" rx="1.5" fill="#b48a78" />
                <rect x="31" y="38" width="15" height="1.8" fill="#f0dcc0" opacity="0.4" />
                <rect x="48" y="18" width="12" height="70" rx="1.5" fill="#6f8798" />
                <rect x="62" y="24" width="14" height="64" rx="1.5" fill="#8a7d9c" />
                <g transform="rotate(-11 90 84)">
                  <rect x="80" y="22" width="13" height="62" rx="1.5" fill="#a87686" />
                  <rect x="80" y="34" width="13" height="1.8" fill="#f2dfcb" opacity="0.45" />
                </g>
                {/* a small brass object where the leaning book leaves a gap */}
                <circle cx="103" cy="84" r="4" fill="#b9924e" opacity="0.8" />
              </g>

              {/* bay 2 — a horizontal stack, a candle, and a gap */}
              <g>
                <rect x="18" y="140" width="54" height="10" rx="1.5" fill="#7b6172" />
                <rect x="21" y="130" width="48" height="9" rx="1.5" fill="#96788a" />
                <rect x="24" y="121" width="42" height="8" rx="1.5" fill="#6d5a7d" />
                {/* candle in a brass dish */}
                <rect x="96" y="128" width="11" height="32" rx="2" fill="#f0e2cd" />
                <rect x="96" y="128" width="11" height="3" rx="1.5" fill="#d8c4aa" />
                <ellipse cx="101.5" cy="161" rx="14" ry="4" fill="#b9924e" />
                <ellipse cx="101.5" cy="126" rx="2" ry="3.4" fill="#ffd98a" />
                <circle cx="101.5" cy="126" r="10" fill="#ffd98a" opacity="0.12" />
                {/* a small framed photograph, propped */}
                <g transform="rotate(4 130 152)">
                  <rect x="120" y="138" width="22" height="26" rx="1.5" fill="#e6d6c4" stroke="#6d4a33" strokeWidth="2" />
                  <circle cx="131" cy="150" r="5.5" fill="#b79ab4" />
                </g>
              </g>

              {/* bay 3 — a plant trailing over the shelf edge */}
              <g>
                <path d="M40 262 q-8 -24 4 -40 q10 -14 26 -12 q16 2 18 18 q2 14 -8 22" fill="#4d6b58" opacity="0.9" />
                <path d="M44 258 q-14 -18 -6 -34" fill="none" stroke="#5f7f6a" strokeWidth="3" />
                <path d="M78 250 q16 -12 14 -30" fill="none" stroke="#5f7f6a" strokeWidth="2.6" />
                <ellipse cx="66" cy="228" rx="6" ry="9" transform="rotate(-18 66 228)" fill="#6b8c74" />
                <ellipse cx="84" cy="240" rx="5" ry="8" transform="rotate(22 84 240)" fill="#5b7a64" />
                <ellipse cx="50" cy="242" rx="5" ry="8" transform="rotate(-30 50 242)" fill="#6b8c74" />
                <path d="M52 250 h28 l-4 22 h-20 Z" fill="#a9755f" stroke="#6f4636" strokeWidth="1.4" />
                <rect x="50" y="246" width="32" height="6" rx="2" fill="#bd8a70" />
              </g>

              {/* bay 4 — a woven basket and a folded blanket */}
              <g>
                <path d="M24 350 q4 -26 26 -26 q22 0 26 26 Z" fill="#8a6a4a" />
                <path d="M24 350 q4 -26 26 -26 q22 0 26 26" fill="none" stroke="#b08e68" strokeWidth="1.6" opacity="0.7" />
                <g stroke="#6f5238" strokeWidth="1" opacity="0.5">
                  <path d="M28 342 h52 M30 334 h48" />
                </g>
                <rect x="88" y="326" width="46" height="12" rx="3" fill="#8d7a9c" />
                <rect x="90" y="316" width="42" height="11" rx="3" fill="#a491b2" />
                <rect x="92" y="307" width="38" height="10" rx="3" fill="#7d6a8c" />
              </g>
            </g>
          </g>


          {/* Subtle Cold Atmosphere Tint */}
          <rect data-node="cold" x="-1200" y="-2400" width="4600" height="4000" fill="#7e9ad4" opacity="0" />
        </svg>

        {/* ── CANVAS LAYER: STRICTLY CLIPPED EXTERIOR WEATHER + PARTICLES ─── */}
        <canvas ref={canvas} className="weather" />

        {/* ── FRONT LAYER: WINDOW FRAME, MIRROR, 3D BED, TEDDIES & PROPS ──── */}
        <svg
          ref={svgFront}
          className="art art-front"
          viewBox="0 0 1440 900"
          preserveAspectRatio="none"
        >
          <defs>
            {/*
              The razai's cloth. Denser and deeper than the old pale lilac: a
              quilt is a heavy winter thing, and at this value the folds below
              have somewhere to go on both sides of the mid-tone.
            */}
            <linearGradient id="quilt-color" gradientUnits="userSpaceOnUse" x1="1180" y1="790" x2="1650" y2="1040">
              <stop offset="0%" stopColor="#9d7b98" />
              <stop offset="45%" stopColor="#83637f" />
              <stop offset="100%" stopColor="#6a4d6a" />
            </linearGradient>

            {/* Light crossing the drape: the crests of the folds catch it. */}
            <linearGradient id="quilt-fold" gradientUnits="userSpaceOnUse" x1="0" y1="790" x2="0" y2="1040">
              <stop offset="0%" stopColor="#e8cfdc" stopOpacity="0.34" />
              <stop offset="30%" stopColor="#e8cfdc" stopOpacity="0.06" />
              <stop offset="62%" stopColor="#4b3348" stopOpacity="0.12" />
              <stop offset="100%" stopColor="#2b1c2b" stopOpacity="0.34" />
            </linearGradient>

            {/* The turn-under: the cloth stops catching light and goes into its own shadow. */}
            <radialGradient id="quilt-shade" cx="0.5" cy="0.28" r="0.78">
              <stop offset="0%" stopColor="#2b1c2b" stopOpacity="0" />
              <stop offset="70%" stopColor="#2b1c2b" stopOpacity="0.10" />
              <stop offset="100%" stopColor="#1b1119" stopOpacity="0.42" />
            </radialGradient>
            <linearGradient id="wood-headboard" x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="#653d24" />
              <stop offset="1" stopColor="#412414" />
            </linearGradient>
            <linearGradient id="mattress-top" x1="0" y1="0" x2="1" y2="1">
              <stop stopColor="#f3eae0" />
              <stop offset="1" stopColor="#dfd0c4" />
            </linearGradient>
            <linearGradient id="mirror-glass-grad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#2c2642" />
              <stop offset="50%" stopColor="#3c3458" />
              <stop offset="100%" stopColor="#262038" />
            </linearGradient>
            {/*
              ONE quilt outline, authored once. Both the back and front layers
              reference this same path, which is what guarantees the fabric is a
              single continuous textile rather than two overlapping blankets.
            */}
            <clipPath id="quilt-clip">
              <path d="M1216 812 Q1300 790 1372 796 Q1448 802 1520 792 Q1584 784 1630 806 Q1656 830 1650 866 Q1642 916 1600 954 Q1546 1000 1476 1022 Q1402 1042 1330 1018 Q1268 996 1244 946 Q1222 896 1236 852 Q1244 826 1216 812 Z" />
            </clipPath>
            {/* Only the part of that one quilt below the pair's chests is drawn
                in front of them. */}
            <clipPath id="quilt-front-clip">
              <path d="M1170 858 Q1360 830 1476 840 Q1580 850 1670 832 L1670 1080 L1170 1080 Z" />
            </clipPath>
            <radialGradient id="lantern-glow">
              <stop stopColor="#ffe1a1" stopOpacity="0.45" />
              <stop offset="1" stopColor="#ffe1a1" stopOpacity="0" />
            </radialGradient>

            <radialGradient id="dream-sky-grad" cx="0.5" cy="0.32" r="0.68">
              <stop offset="0%" stopColor="#fde1c8" stopOpacity="0.65" />
              <stop offset="48%" stopColor="#8d658c" stopOpacity="0.88" />
              <stop offset="100%" stopColor="#2e2144" stopOpacity="1" />
            </radialGradient>

            {/* Functional Mirror Glass Clip Boundary */}
            <clipPath id="mirror-glass-clip">
              <path d="M1152 806 V592 A53 53 0 0 1 1258 592 V806 Z" />
            </clipPath>

            {/* Scalloped Fluffy Thought-Cloud Portal Clip Boundary (Cues 28-29) */}
            <clipPath id="dream-cloud-clip">
              <path d="M-190 35 C-238 32 -255 -28 -205 -56 C-212 -112 -148 -148 -98 -122 C-72 -172 18 -178 52 -128 C108 -154 176 -116 174 -58 C228 -36 226 36 172 48 C156 96 86 110 42 84 C0 116 -78 112 -106 76 C-152 94 -198 68 -190 35 Z" />
            </clipPath>
          </defs>

          {/* ── PERSISTENT TRIPLE-BAY BEDROOM WINDOW (NEVER DISAPPEARS) ───── */}
          <g data-node="window">
            {/* Outer architectural wood frame */}
            <rect
              x="402"
              y="130"
              width="706"
              height="452"
              rx="32"
              fill="none"
              stroke="#684a54"
              strokeWidth="22"
            />
            {/* Inner recessed window casing depth */}
            {[420, 650, 880].map((px) => (
              <g key={px}>
                <rect
                  x={px}
                  y="148"
                  width="210"
                  height="414"
                  rx="24"
                  fill="none"
                  stroke="#9c7a86"
                  strokeWidth="5"
                />
                {/* Windowpane cross mullions */}
                <path
                  d={`M${px + 105} 150 V560 M${px + 4} 352 H${px + 206}`}
                  stroke="#8b6c7a"
                  strokeWidth="5"
                />
                {/* Subtle diagonal glass reflection streaks */}
                <path
                  d={`M${px + 28} 205 L${px + 85} 165 M${px + 34} 230 L${px + 110} 175 M${px + 115} 530 L${px + 188} 470`}
                  stroke="#ffffff"
                  strokeWidth="3.5"
                  strokeLinecap="round"
                  opacity="0.1"
                />
              </g>
            ))}

            {/* Projecting wooden window sill ledge + shadow */}
            <path d="M385 596 H1125" stroke="#181224" strokeWidth="10" opacity="0.35" />
            <rect x="380" y="576" width="750" height="22" rx="6" fill="#7c5648" stroke="#4a3028" strokeWidth="2" />
            {/* Small potted windowsill succulent & keepsake */}
            <g transform="translate(465 552)">
              <path d="M-12 0 H12 L9 24 H-9 Z" fill="#b47b6c" />
              <ellipse cx="-6" cy="-5" rx="7" ry="10" transform="rotate(-20 -6 -5)" fill="#799476" />
              <ellipse cx="6" cy="-5" rx="7" ry="10" transform="rotate(20 6 -5)" fill="#799476" />
              <ellipse cx="0" cy="-8" rx="6" ry="11" fill="#8da888" />
            </g>

            {/* Curtain rod & finial rings */}
            <line x1="365" y1="108" x2="1145" y2="108" stroke="#61423c" strokeWidth="8" strokeLinecap="round" />
            <circle cx="362" cy="108" r="9" fill="#9c7260" />
            <circle cx="1148" cy="108" r="9" fill="#9c7260" />

            {/* Soft weighted curtains with natural fabric folds */}
            <g data-node="curtainA">
              <path
                d="M382 114 Q362 325 384 576 H445 Q424 340 434 114 Z"
                fill="#7b5b76"
                stroke="#583f56"
                strokeWidth="2"
              />
              <path d="M398 120 Q384 330 400 572 M416 120 Q406 335 422 572" stroke="#9e7d98" strokeWidth="2.2" fill="none" opacity="0.45" />
            </g>
            <g data-node="curtainB">
              <path
                d="M622 114 Q608 320 622 576 H658 Q668 320 656 114 Z"
                fill="#73546f"
                stroke="#583f56"
                strokeWidth="1.8"
                opacity="0.9"
              />
            </g>
            <g data-node="curtainC">
              <path
                d="M1066 114 Q1086 325 1064 576 H1126 Q1142 340 1120 114 Z"
                fill="#7b5b76"
                stroke="#583f56"
                strokeWidth="2"
              />
              <path d="M1086 120 Q1098 335 1084 572 M1105 120 Q1116 330 1102 572" stroke="#9e7d98" strokeWidth="2.2" fill="none" opacity="0.45" />
            </g>

            {/* Warm fairy lights strung gently across window top arch */}
            <path
              d="M415 152 Q525 186 640 152 Q755 186 870 152 Q985 186 1095 152"
              fill="none"
              stroke="#9e828c"
              strokeWidth="1.6"
            />
            {[450, 525, 600, 680, 755, 830, 910, 985, 1060].map((fx, i) => (
              <g key={fx}>
                <circle cx={fx} cy={i % 2 ? 168 : 162} r="3.5" fill="#f7dba8" />
                <circle cx={fx} cy={i % 2 ? 168 : 162} r="9" fill="#ffe1a6" opacity="0.14" />
              </g>
            ))}
          </g>

          {/* ── FUNCTIONAL DRESSING TABLE & REAL-TIME MIRROR (BESIDE BED) ── */}
          <g data-node="mirrorGroup">
            {/* Vanity floor shadow */}
            <ellipse cx="1205" cy="912" rx="82" ry="12" fill="#0d0a16" opacity="0.4" />
            {/* Mirror carved wooden bezel */}
            <path
              d="M1142 812 V590 A63 63 0 0 1 1268 590 V812 Z"
              fill="#563421"
              stroke="#2e1a0f"
              strokeWidth="3"
            />
            {/* Mirror Glass Backing */}
            <path
              d="M1152 806 V592 A53 53 0 0 1 1258 592 V806 Z"
              fill="url(#mirror-glass-grad)"
            />

            {/* REAL-TIME MIRRORED CHARACTER REFLECTIONS (clipped inside mirror glass!) */}
            <g clipPath="url(#mirror-glass-clip)">
              <g data-node="mirrorWrapA">
                <BearRig id="mirror-a" variant="a" />
              </g>
              <g data-node="mirrorWrapB">
                <BearRig id="mirror-b" variant="b" />
              </g>
              {/* Diagonal glass sheen & inner rim reflection over reflected teddies */}
              <path
                d="M1146 650 L1225 545 M1146 685 L1255 552"
                stroke="#ffffff"
                strokeWidth="10"
                opacity="0.09"
              />
              <path
                d="M1152 806 V592 A53 53 0 0 1 1258 592 V806"
                fill="none"
                stroke="#e8d8f0"
                strokeWidth="3"
                opacity="0.24"
              />
            </g>

            {/* Dressing Table Console (occludes everything below y = 808) */}
            <rect x="1128" y="808" width="154" height="58" rx="5" fill="#4f2f1d" stroke="#2d190e" strokeWidth="2" />
            <rect x="1138" y="818" width="62" height="36" rx="3" fill="#633e28" stroke="#2d190e" strokeWidth="1.2" />
            <rect x="1210" y="818" width="62" height="36" rx="3" fill="#633e28" stroke="#2d190e" strokeWidth="1.2" />
            <circle cx="1169" cy="836" r="3.5" fill="#dfb86f" />
            <circle cx="1241" cy="836" r="3.5" fill="#dfb86f" />
            {/* Vanity Legs */}
            <rect x="1138" y="866" width="12" height="44" fill="#3a2114" />
            <rect x="1260" y="866" width="12" height="44" fill="#3a2114" />
            {/* Small perfume bottle & candle on vanity top */}
            <rect x="1148" y="786" width="16" height="22" rx="4" fill="#dcb8d4" stroke="#997396" strokeWidth="1.2" />
            <circle cx="1156" cy="782" r="4" fill="#e5c782" />
            <rect x="1242" y="790" width="14" height="18" rx="2" fill="#f3e2ce" />
            <ellipse cx="1249" cy="785" rx="2.5" ry="4.5" fill="#ffd98a" />
          </g>

          {/* ── DIAGONAL 3D-PERSPECTIVE WOODEN BED (BESIDE WINDOW & MIRROR) ─ */}
          <g data-node="bed">
            {/* Deep floor contact shadow under diagonal bed */}
            <polygon
              points="1235,965 1545,1005 1665,865 1370,835"
              fill="#0c0916"
              opacity="0.5"
            />

            {/* Back Headposts & Carved Walnut Headboard along back wall */}
            <rect x="1362" y="655" width="22" height="190" rx="6" fill="#52301b" stroke="#2d180d" strokeWidth="2" />
            <ellipse cx="1373" cy="655" rx="14" ry="8" fill="#76492d" stroke="#2d180d" strokeWidth="1.5" />
            <rect x="1635" y="680" width="22" height="195" rx="6" fill="#52301b" stroke="#2d180d" strokeWidth="2" />
            <ellipse cx="1646" cy="680" rx="14" ry="8" fill="#76492d" stroke="#2d180d" strokeWidth="1.5" />

            <path
              d="M1373 668 Q1510 645 1646 692 V825 Q1510 812 1373 796 Z"
              fill="url(#wood-headboard)"
              stroke="#2d180d"
              strokeWidth="2.2"
            />
            <path
              d="M1373 668 Q1510 648 1646 692"
              fill="none"
              stroke="#7e5134"
              strokeWidth="8"
              strokeLinecap="round"
            />
            <path
              d="M1402 706 Q1510 692 1618 724"
              fill="none"
              stroke="#70442a"
              strokeWidth="2.5"
              opacity="0.7"
            />

            {/* Diagonal Wooden Side Rail & Front Frame drawn UNDERNEATH Mattress */}
            <polygon
              points="1368,828 1244,954 1244,974 1368,848"
              fill="#4d2c19"
              stroke="#2a150b"
              strokeWidth="1.8"
            />
            <polygon
              points="1244,954 1532,992 1532,1012 1244,974"
              fill="#5d3620"
              stroke="#2a150b"
              strokeWidth="1.8"
            />

            {/* Thick 3D Perspective Mattress + Side Thickness + Piping */}
            {/* Mattress diagonal LEFT side thickness face */}
            <polygon
              points="1368,782 1244,908 1244,954 1368,828"
              fill="#ccb8ae"
              stroke="#9e8780"
              strokeWidth="1.6"
            />
            {/* Mattress FRONT thickness face */}
            <polygon
              points="1244,908 1532,946 1532,992 1244,954"
              fill="#ded0c6"
              stroke="#9e8780"
              strokeWidth="1.6"
            />
            {/* Top mattress sleeping surface (angled diagonally forward!) */}
            <polygon
              points="1368,782 1640,814 1532,946 1244,908"
              fill="url(#mattress-top)"
              stroke="#b8a19a"
              strokeWidth="2"
            />
            {/* Mattress quilted surface stitching & piping */}
            <path
              d="M1368 782 L1244 908 L1532 946 L1640 814"
              fill="none"
              stroke="#cbb4ac"
              strokeWidth="4.5"
              strokeLinejoin="round"
            />
            <path
              d="M1430 792 L1320 916 M1505 800 L1400 926 M1575 808 L1470 936 M1308 844 L1588 878"
              stroke="#c4aea7"
              strokeWidth="1.2"
              strokeDasharray="4 7"
              opacity="0.65"
            />

            {/* Plump Cushioned Pillows */}
            <path
              d="M1382 778 Q1432 762 1485 776 L1462 812 Q1410 812 1366 798 Z"
              fill="#f8f0ec"
              stroke="#c6b0ac"
              strokeWidth="1.5"
            />
            <path
              d="M1496 786 Q1554 776 1608 796 L1582 830 Q1525 826 1476 812 Z"
              fill="#efe3eb"
              stroke="#bfa9b8"
              strokeWidth="1.5"
            />

            {/* Front-left footpost */}
            <rect x="1226" y="886" width="22" height="114" rx="6" fill="#5e3821" stroke="#2d180d" strokeWidth="2" />
            <ellipse cx="1237" cy="886" rx="14" ry="8" fill="#815233" stroke="#2d180d" strokeWidth="1.5" />
            {/* Front-right footpost */}
            <rect x="1524" y="922" width="22" height="116" rx="6" fill="#5e3821" stroke="#2d180d" strokeWidth="2" />
            <ellipse cx="1535" cy="922" rx="14" ry="8" fill="#815233" stroke="#2d180d" strokeWidth="1.5" />
          </g>

          {/* ── WOODEN FOOTSTOOLS FOR WINDOW-GAZING (CUE 42) ──────────────── */}
          {(["stoolA", "stoolB"] as const).map((stoolId) => (
            <g key={stoolId} data-node={stoolId} opacity="0">
              <ellipse cx="0" cy="48" rx="46" ry="8" fill="#0d0a16" opacity="0.4" />
              <path d="M-32 8 L-40 48 H-28 L-22 8 Z" fill="#4f2f1d" stroke="#2a160c" strokeWidth="1.5" />
              <path d="M32 8 L40 48 H28 L22 8 Z" fill="#4f2f1d" stroke="#2a160c" strokeWidth="1.5" />
              <rect x="-44" y="-6" width="88" height="16" rx="5" fill="#73482e" stroke="#361f12" strokeWidth="1.8" />
              <path d="M-36 -2 H36" stroke="#996444" strokeWidth="2.5" strokeLinecap="round" opacity="0.5" />
            </g>
          ))}

          {/* ── THE WINTER RAZAI: ONE SHARED BLANKET ────────────────────────
              This is a single piece of bedding, not two.

              There is exactly one outline, authored once and reused three times:

                • `quilt-back`  — the whole textile, behind the plushies
                • `quilt`       — the same outline, clipped to the region below
                                  the pair's chests, drawn in front of them

              Because both layers share one path, the fabric is continuous
              through and around the bodies: there is no seam to read as a
              second blanket, and the paws contact the same cloth the bodies
              are under.

              What changed is the *surface*. It used to be one flat fill with a
              diagonal grid, which at any size reads as a pale blob — no weight,
              no drape, no fold. Real bedding is read almost entirely from its
              folds: broad valleys where it hangs between two bodies, a rolled
              hem at the top, short creases where a paw presses in, and quilting
              that only shows where the cloth turns away from the light.
          ─────────────────────────────────────────────────────────────────── */}

          {/* ── CHARACTER CONTACT SHADOWS ───────────────────────────────────── */}
          <ellipse data-node="shadowA" rx="78" ry="19" fill="url(#contact-shadow)" opacity="0.9" />
          <ellipse data-node="shadowB" rx="78" ry="19" fill="url(#contact-shadow)" opacity="0.9" />

          {/* ── MOCHI (TEDDY A) & YUME (TEDDY B) ──────────────────────────── */}
          <g data-node="stageBears">
            <BearRig id="a" variant="a" />
            <BearRig id="b" variant="b" />
          </g>

          {/* ── THE FRONT OF THE ONE QUILT ─────────────────────────────────── */}
          <g data-node="quilt" opacity="0">
            <g clipPath="url(#quilt-front-clip)">
              <path
                d="M1216 812 Q1300 790 1372 796 Q1448 802 1520 792 Q1584 784 1630 806 Q1656 830 1650 866 Q1642 916 1600 954 Q1546 1000 1476 1022 Q1402 1042 1330 1018 Q1268 996 1244 946 Q1222 896 1236 852 Q1244 826 1216 812 Z"
                fill="url(#quilt-color)"
                stroke="#4d3649"
                strokeWidth="2.4"
                strokeLinejoin="round"
              />
              <g clipPath="url(#quilt-clip)">
                <rect x="1150" y="760" width="540" height="300" fill="url(#quilt-fold)" />
                <rect x="1150" y="760" width="540" height="300" fill="url(#quilt-shade)" />
              </g>
            </g>

            {/*
              The rolled fold across their bodies: this is the edge the paws rest
              on, so it has to read as soft fabric with weight in it — a lit top,
              a shadowed underside, and a stitch line just below the roll.
            */}
            <path
              d="M1226 876 Q1310 852 1386 860 Q1466 868 1540 856 Q1596 848 1640 868"
              fill="none" stroke="#5b4359" strokeWidth="16" strokeLinecap="round" opacity="0.55"
            />
            <path
              d="M1226 872 Q1310 848 1386 856 Q1466 864 1540 852 Q1596 844 1640 864"
              fill="none" stroke="#e3c9d7" strokeWidth="11" strokeLinecap="round" opacity="0.9"
            />
            <path
              d="M1226 870 Q1310 846 1386 854 Q1466 862 1540 850 Q1596 842 1640 862"
              fill="none" stroke="#fff0f7" strokeWidth="3" strokeLinecap="round" opacity="0.5"
            />
            <path
              d="M1228 884 Q1310 862 1386 870 Q1466 878 1540 866 Q1596 858 1638 878"
              fill="none" stroke="#8f7189" strokeWidth="1.4" strokeDasharray="5 6" opacity="0.45"
            />
          </g>

          {/* ── THE BACK OF THE ONE QUILT ──────────────────────────────────── */}
          <g data-node="quilt-back" opacity="0">
            <path
              d="M1216 812 Q1300 790 1372 796 Q1448 802 1520 792 Q1584 784 1630 806 Q1656 830 1650 866 Q1642 916 1600 954 Q1546 1000 1476 1022 Q1402 1042 1330 1018 Q1268 996 1244 946 Q1222 896 1236 852 Q1244 826 1216 812 Z"
              fill="url(#quilt-color)"
              stroke="#4d3649"
              strokeWidth="2.4"
              strokeLinejoin="round"
            />

            <g clipPath="url(#quilt-clip)">
              {/* Broad drape: light lands on every crest, falls into every valley.
                  This is what gives the mass volume instead of a flat fill. */}
              <rect x="1150" y="760" width="540" height="300" fill="url(#quilt-fold)" />
              {/* The underside of the drape, where it turns under toward the bed. */}
              <rect x="1150" y="760" width="540" height="300" fill="url(#quilt-shade)" />

              {/* Hanging folds — soft, uneven, spaced like cloth rather than a grid. */}
              <g stroke="#4d3649" strokeWidth="7" strokeLinecap="round" opacity="0.16" fill="none">
                <path d="M1268 850 Q1256 930 1282 1006" />
                <path d="M1338 846 Q1332 934 1352 1024" />
                <path d="M1416 848 Q1418 938 1428 1030" />
                <path d="M1494 848 Q1502 934 1502 1022" />
                <path d="M1570 844 Q1586 924 1580 1002" />
              </g>
              <g stroke="#d9bccb" strokeWidth="2.6" strokeLinecap="round" opacity="0.22" fill="none">
                <path d="M1276 850 Q1266 930 1290 1004" />
                <path d="M1346 846 Q1340 934 1360 1022" />
                <path d="M1424 848 Q1426 938 1436 1028" />
                <path d="M1502 848 Q1510 934 1510 1020" />
                <path d="M1578 844 Q1594 924 1588 1000" />
              </g>

              {/* Quilting. Fine, low-contrast, and clipped to the cloth — a real
                  quilt's stitches only catch the eye where the fabric rolls. */}
              <g stroke="#e0c6d3" strokeWidth="1.1" strokeDasharray="4 7" opacity="0.2" fill="none">
                <path d="M1170 800 L1440 1050 M1230 790 L1500 1040 M1290 782 L1560 1032 M1350 776 L1620 1026 M1410 772 L1680 1022" />
                <path d="M1170 1050 L1440 800 M1230 1060 L1500 810 M1290 1070 L1560 820 M1350 1080 L1620 830 M1410 1090 L1680 840" />
              </g>

              {/* Padded volume along the upper fold. */}
              <path
                d="M1248 824 Q1322 802 1400 806 Q1490 810 1564 800 Q1608 794 1638 812"
                fill="none" stroke="#e2c8d6" strokeWidth="5" strokeLinecap="round" opacity="0.42"
              />
              <path
                d="M1236 868 Q1292 848 1360 854"
                fill="none" stroke="#c5a5ba" strokeWidth="3.4" strokeLinecap="round" opacity="0.34"
              />

              {/* Embroidery, low on the drape where a real quilt would carry it. */}
              <g opacity="0.5">
                <path
                  d="M1452 952 q-13-17-21-4 q-3 9 21 23 q24-14 21-23 q-8-13-21 4"
                  fill="#d8b3c8"
                />
                <path
                  d="M1452 952 q-13-17-21-4 q-3 9 21 23 q24-14 21-23 q-8-13-21 4"
                  fill="none" stroke="#f0dae6" strokeWidth="1" strokeDasharray="3 4" opacity="0.6"
                />
              </g>
            </g>

            {/* Creases where the paws press into the cloth. */}
            <g stroke="#553c50" strokeWidth="2" strokeLinecap="round" opacity="0.2" fill="none">
              <path d="M1310 900 Q1330 934 1322 968" />
              <path d="M1452 902 Q1466 938 1460 972" />
            </g>
          </g>

          {/* Thought Cloud Trail Bubbles rising from Mochi's head (Cues 28–29) */}
          <g data-node="thought" opacity="0">
            <circle cx="-12" cy="4" r="6" fill="#f2e6f5" stroke="#caaede" strokeWidth="1.6" opacity="0.92" />
            <circle cx="8" cy="-26" r="10" fill="#f2e6f5" stroke="#caaede" strokeWidth="1.8" opacity="0.94" />
            <circle cx="24" cy="-64" r="15" fill="#f2e6f5" stroke="#caaede" strokeWidth="2" opacity="0.96" />
          </g>

          {/* Scalloped Fluffy Thought-Cloud Dream Portal (Cues 28–29) */}
          <g data-node="dreamScene" opacity="0">
            <g clipPath="url(#dream-cloud-clip)">
              <rect x="-260" y="-200" width="520" height="340" fill="url(#dream-sky-grad)" />
              {/* Soft golden bokeh orbs */}
              <circle cx="-120" cy="-65" r="28" fill="#ffe6bf" opacity="0.2" />
              <circle cx="125" cy="-50" r="34" fill="#ffd9ec" opacity="0.18" />
              <circle cx="-45" cy="-115" r="18" fill="#fff0d1" opacity="0.22" />
              <circle cx="75" cy="-105" r="22" fill="#ffe1ea" opacity="0.18" />
              <ellipse cx="0" cy="105" rx="250" ry="65" fill="#5e436a" opacity="0.62" />
              <circle cx="-90" cy="-85" r="2.8" fill="#fff7e2" opacity="0.78" />
              <circle cx="95" cy="-95" r="2.4" fill="#fff7e2" opacity="0.78" />
              <circle cx="60" cy="-45" r="2" fill="#ffe6f0" opacity="0.7" />
              <circle cx="-65" cy="-40" r="2.4" fill="#ffe6f0" opacity="0.75" />
              <BearRig id="dream-a" variant="a" />
              <BearRig id="dream-b" variant="b" />
            </g>
            {/* Fluffy scalloped outer cloud rim */}
            <path
              d="M-190 35 C-238 32 -255 -28 -205 -56 C-212 -112 -148 -148 -98 -122 C-72 -172 18 -178 52 -128 C108 -154 176 -116 174 -58 C228 -36 226 36 172 48 C156 96 86 110 42 84 C0 116 -78 112 -106 76 C-152 94 -198 68 -190 35 Z"
              fill="none"
              stroke="#f2e2f7"
              strokeWidth="6"
              opacity="0.88"
            />
          </g>
          <g data-node="gifts" opacity="0">
            <rect x="-20" y="-34" width="40" height="34" rx="5" fill="#c89dad" stroke="#7c5d72" strokeWidth="1.5" />
            <rect x="-23" y="-42" width="46" height="10" rx="3" fill="#d7b1bf" stroke="#7c5d72" strokeWidth="1.5" />
            <path d="M0 -42 V0 M-20 -18 H20" stroke="#f7e9d3" strokeWidth="4" />
            <path d="M0 -43 C-20 -58 -20 -34 0 -43 C20 -58 20 -34 0 -43" fill="none" stroke="#f7e9d3" strokeWidth="3.2" />
          </g>

          <g data-node="flowers" opacity="0">
            <path d="M0 24 L-12 -18 M0 24 L6 -24 M0 24 L18 -12" stroke="#859a7e" strokeWidth="2.8" />
            {[-12, 6, 18].map((x, idx) => (
              <g key={x} transform={`translate(${x} ${-18 + idx * 4})`}>
                <circle cx="-5" r="7" fill="#dfadc2" />
                <circle cx="5" r="7" fill="#dfadc2" />
                <circle cy="-5" r="7" fill="#dfadc2" />
                <circle cy="5" r="7" fill="#dfadc2" />
                <circle r="4" fill="#f2dba4" />
              </g>
            ))}
            <path d="M-15 8 L17 7 L7 36 H-6 Z" fill="#ebd9c3" />
          </g>

          <g data-node="ringbox" opacity="0">
            {/* Open velvet ring box + aligned gleaming ring */}
            <rect x="-15" y="-6" width="30" height="15" rx="4" fill="#4f293b" stroke="#2c1420" strokeWidth="1.4" />
            <path d="M-15 -6 L-12 -24 Q0 -28 12 -24 L15 -6 Z" fill="#6b3750" stroke="#2c1420" strokeWidth="1.4" />
            <ellipse cy="-6" rx="10" ry="3.5" fill="#f3e5ec" />
            <circle cy="-12" r="5.5" fill="none" stroke="#f7d87c" strokeWidth="2.6" />
            <polygon points="0,-20 3,-17 0,-14 -3,-17" fill="#eef9ff" />
          </g>

          <g data-node="cigarette" opacity="0">
            {/* Slender unbranded restrained cigarette */}
            <rect x="-2" y="-2" width="18" height="3.2" rx="1" fill="#f2ece4" stroke="#b8aea2" strokeWidth="0.6" />
            <rect x="-2" y="-2" width="5" height="3.2" rx="1" fill="#c9955e" />
            <circle cx="16" cy="-0.4" r="1.4" fill="#e67e55" opacity="0.85" />
          </g>

          <g data-node="letter" opacity="0">
            <rect x="-21" y="-14" width="42" height="28" rx="4" fill="#f4e6d2" stroke="#ab9498" strokeWidth="1.5" />
            <path d="M-19 -12 L0 2 L19 -12" fill="none" stroke="#ab9498" strokeWidth="1.5" />
            <circle cy="2" r="3.6" fill="#c28ca0" />
          </g>

          {/* Phone Back Casing (screen faces Yume, NEVER audience!) */}
          <g data-node="phone" opacity="0">
            <rect x="-13" y="-25" width="26" height="48" rx="5" fill="#473852" stroke="#d9bfd1" strokeWidth="1.4" />
            <rect x="-9" y="-20" width="9" height="13" rx="3" fill="#2f2438" />
            <circle cx="-4.5" cy="-16" r="2.2" fill="#8d82a3" />
            <circle cx="-4.5" cy="-10" r="2.2" fill="#8d82a3" />
          </g>

          <g data-node="lantern" opacity="0">
            <circle r="52" fill="url(#lantern-glow)" />
            <path d="M-10 -4 Q0 -14 10 -4 V18 Q0 26 -10 18 Z" fill="#efd29b" stroke="#ab8279" strokeWidth="1.4" />
            <path d="M-6 -7 v-9 q6-10 12 0 v9" fill="none" stroke="#c2a8a9" strokeWidth="1.8" />
            <path d="M0 -3 V18" stroke="#fff2cc" strokeWidth="2.8" />
          </g>

          {/* Incoming "Pull up" Notification (Cue 2 ONLY) */}
          <g data-node="message" opacity="0">
            <rect x="0" y="0" width="152" height="64" rx="18" fill="#f3e9e4" stroke="#cab4c8" strokeWidth="1.5" />
            <circle cx="22" cy="21" r="4.5" fill="#b39bbf" />
            <path d="M34 21 H72" stroke="#b9a0b5" strokeWidth="2.8" strokeLinecap="round" />
            <text x="22" y="49" fontFamily="system-ui" fontSize="18" fill="#4e3d50">
              Pull up
            </text>
          </g>

        </svg>
      </div>

      {/*
        The ending's glass. Mounted after the grade so the room is graded first
        and then sealed — the dome encloses a finished image rather than being
        something the grade washes over.
      */}
      <GlassBubble presence={0} />

      <CinematicGrade />

      <div className="vignette" aria-hidden="true" />
      <LyricsDisplay ref={lyrics} />

      {orbitHud !== null && (
        <div className="orbit-badge" role="status" aria-live="polite">
          360° {orbitHud}°
        </div>
      )}

      {fastBadge && (
        <div className="fast-badge" role="status" aria-live="polite">
          2x &gt;&gt;
        </div>
      )}

      {seekBadge && (
        <div className={`seek-ripple seek-${seekBadge.side}`} role="status" aria-live="polite">
          {seekBadge.label}
        </div>
      )}
    </div>
  );
}));
