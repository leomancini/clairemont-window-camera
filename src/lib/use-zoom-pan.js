import { useCallback, useEffect, useRef, useState } from "react";

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 8;

const DOUBLE_TAP_ZOOM = 2.5;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 30;
const TAP_SLOP_PX = 6;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// Zoom and pan for an image centered inside a stage element.
//
// The view is { scale, x, y }: the image is scaled about its center and then
// shifted by (x, y) pixels. Supports wheel / trackpad pinch, touch pinch,
// drag to pan, and double-click / double-tap to toggle.
export function useZoomPan() {
  const stageRef = useRef(null);
  const imgRef = useRef(null);

  const [view, setView] = useState({ scale: 1, x: 0, y: 0 });
  const viewRef = useRef(view);

  // Commit a view, clamped so the image can't be dragged off the stage.
  const apply = useCallback((next) => {
    const stage = stageRef.current;
    const img = imgRef.current;
    const scale = clamp(next.scale, MIN_ZOOM, MAX_ZOOM);
    let { x, y } = next;
    if (stage && img) {
      const maxX = Math.max(
        0,
        (img.offsetWidth * scale - stage.clientWidth) / 2
      );
      const maxY = Math.max(
        0,
        (img.offsetHeight * scale - stage.clientHeight) / 2
      );
      x = clamp(x, -maxX, maxX);
      y = clamp(y, -maxY, maxY);
    }
    if (scale === 1) {
      x = 0;
      y = 0;
    }
    const prev = viewRef.current;
    if (prev.scale === scale && prev.x === x && prev.y === y) return;
    const v = { scale, x, y };
    viewRef.current = v;
    setView(v);
  }, []);

  // Zoom to `scale`, keeping the point under (clientX, clientY) fixed. With
  // no point given, zooms about the center of the stage.
  const zoomAt = useCallback(
    (scale, clientX, clientY) => {
      const stage = stageRef.current;
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const px = clientX == null ? 0 : clientX - (rect.left + rect.width / 2);
      const py = clientY == null ? 0 : clientY - (rect.top + rect.height / 2);
      const v = viewRef.current;
      const s = clamp(scale, MIN_ZOOM, MAX_ZOOM);
      const k = s / v.scale;
      apply({ scale: s, x: px - (px - v.x) * k, y: py - (py - v.y) * k });
    },
    [apply]
  );

  const zoomBy = useCallback(
    (factor) => zoomAt(viewRef.current.scale * factor),
    [zoomAt]
  );

  const reset = useCallback(() => apply({ scale: 1, x: 0, y: 0 }), [apply]);

  // Wheel and trackpad pinch. Registered natively because the listener has to
  // be non-passive to stop the browser from zooming or scrolling the page.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return undefined;

    const onWheel = (e) => {
      e.preventDefault();
      const lines = e.deltaMode === 1 ? 16 : 1;
      // Trackpad pinches arrive as ctrl+wheel with small deltas.
      const rate = e.ctrlKey ? 0.01 : 0.002;
      const factor = Math.exp(-e.deltaY * lines * rate);
      zoomAt(viewRef.current.scale * factor, e.clientX, e.clientY);
    };
    // Safari fires its own gesture events for pinches; swallow them so the
    // page itself doesn't zoom.
    const stop = (e) => e.preventDefault();

    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("gesturestart", stop);
    stage.addEventListener("gesturechange", stop);
    return () => {
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("gesturestart", stop);
      stage.removeEventListener("gesturechange", stop);
    };
  }, [zoomAt]);

  // Keep the pan within bounds when the stage changes size.
  useEffect(() => {
    const onResize = () => apply(viewRef.current);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [apply]);

  const pointers = useRef(new Map());
  const gesture = useRef({ moved: false, travel: 0, lastTap: null });
  const [dragging, setDragging] = useState(false);

  const onPointerDown = useCallback((e) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    // Controls overlaid on the stage (marked data-zoom-ignore) handle their
    // own clicks. Checked by position rather than event target, because a
    // press on a disabled button is reported against whatever is behind it.
    const overlays = e.currentTarget.querySelectorAll("[data-zoom-ignore]");
    for (const el of overlays) {
      const r = el.getBoundingClientRect();
      if (
        e.clientX >= r.left &&
        e.clientX <= r.right &&
        e.clientY >= r.top &&
        e.clientY <= r.bottom
      )
        return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (pointers.current.size === 1) {
      g.moved = false;
      g.travel = 0;
    } else {
      g.moved = true;
    }
    setDragging(true);
  }, []);

  const onPointerMove = useCallback(
    (e) => {
      const prev = pointers.current.get(e.pointerId);
      if (!prev) return;
      const cur = { x: e.clientX, y: e.clientY };
      const g = gesture.current;

      if (pointers.current.size === 1) {
        g.travel += dist(prev, cur);
        if (g.travel > TAP_SLOP_PX) g.moved = true;
        const v = viewRef.current;
        apply({ ...v, x: v.x + cur.x - prev.x, y: v.y + cur.y - prev.y });
      } else if (pointers.current.size === 2) {
        const [other] = [...pointers.current.entries()]
          .filter(([id]) => id !== e.pointerId)
          .map(([, p]) => p);
        const prevDist = dist(prev, other);
        const curDist = dist(cur, other);
        const prevMid = {
          x: (prev.x + other.x) / 2,
          y: (prev.y + other.y) / 2
        };
        const curMid = { x: (cur.x + other.x) / 2, y: (cur.y + other.y) / 2 };
        if (prevDist > 0) {
          zoomAt(
            viewRef.current.scale * (curDist / prevDist),
            curMid.x,
            curMid.y
          );
        }
        const v = viewRef.current;
        apply({
          ...v,
          x: v.x + curMid.x - prevMid.x,
          y: v.y + curMid.y - prevMid.y
        });
        g.moved = true;
      }

      pointers.current.set(e.pointerId, cur);
    },
    [apply, zoomAt]
  );

  const endPointer = useCallback(
    (e, cancelled) => {
      if (!pointers.current.has(e.pointerId)) return;
      pointers.current.delete(e.pointerId);
      if (pointers.current.size > 0) return;
      setDragging(false);

      const g = gesture.current;
      if (cancelled || g.moved) {
        g.lastTap = null;
        return;
      }
      // A clean tap: a second one nearby and soon after toggles the zoom.
      const tap = { t: performance.now(), x: e.clientX, y: e.clientY };
      const last = g.lastTap;
      if (
        last &&
        tap.t - last.t < DOUBLE_TAP_MS &&
        dist(tap, last) < DOUBLE_TAP_PX
      ) {
        g.lastTap = null;
        if (viewRef.current.scale > 1) reset();
        else zoomAt(DOUBLE_TAP_ZOOM, tap.x, tap.y);
      } else {
        g.lastTap = tap;
      }
    },
    [reset, zoomAt]
  );

  const onPointerUp = useCallback((e) => endPointer(e, false), [endPointer]);
  const onPointerCancel = useCallback((e) => endPointer(e, true), [endPointer]);

  return {
    stageRef,
    imgRef,
    view,
    dragging,
    zoomBy,
    reset,
    stageProps: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel }
  };
}
