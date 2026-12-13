import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import {
  Play,
  Pause,
  ChevronLeft,
  ChevronRight,
  ImageOff,
  Minus,
  Plus
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { MAX_ZOOM, MIN_ZOOM, useZoomPan } from "@/lib/use-zoom-pan";

const BASE_URL =
  "https://clairemont-window-timelapse.s3.us-east-1.amazonaws.com/";

// First captured image: 2026-06-07 at 13:00. Images exist hourly after that.
const START_YEAR = 2026;
const START_MONTH = 6; // June (1-based)
const START_DAY = 7;
const START_HOUR = 13;

const pad = (n) => String(n).padStart(2, "0");

const imageUrl = ({ y, m, d }, hour) =>
  `${BASE_URL}${y}-${pad(m)}-${pad(d)}-${pad(hour)}-00.jpg`;

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec"
];

const formatDay = ({ y, m, d }) => {
  const date = new Date(y, m - 1, d);
  return `${WEEKDAYS[date.getDay()]}, ${MONTHS[m - 1]} ${d}`;
};

const formatDayShort = ({ m, d }) => `${MONTHS[m - 1]} ${d}`;

const formatHour = (hour) => {
  const period = hour < 12 ? "AM" : "PM";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:00 ${period}`;
};

// Every day from the first capture through today. Each day carries the range
// of hours that actually have images: the first day starts at START_HOUR, and
// today only goes up to the most recent hour.
const buildAllDays = () => {
  const start = new Date(START_YEAR, START_MONTH - 1, START_DAY);
  const now = new Date();

  const days = [];
  const cursor = new Date(start);
  cursor.setHours(12, 0, 0, 0); // noon avoids DST edge cases when stepping

  while (cursor <= now) {
    const y = cursor.getFullYear();
    const m = cursor.getMonth() + 1;
    const d = cursor.getDate();

    const isFirst = y === START_YEAR && m === START_MONTH && d === START_DAY;
    const isToday =
      y === now.getFullYear() &&
      m === now.getMonth() + 1 &&
      d === now.getDate();

    days.push({
      y,
      m,
      d,
      minHour: isFirst ? START_HOUR : 0,
      maxHour: isToday ? now.getHours() : 23
    });

    cursor.setDate(cursor.getDate() + 1);
  }

  return days;
};

const isValidFrame = (day, hour) =>
  !!day && hour >= day.minHour && hour <= day.maxHour;

// Hours that have an image for a given day.
const hoursForDay = (day) => {
  const out = [];
  if (!day) return out;
  for (let h = day.minHour; h <= day.maxHour; h++) out.push(h);
  return out;
};

// Indices (into allDays) of the days that have an image at a given hour.
const dayIdxsForHour = (allDays, hour) => {
  const out = [];
  allDays.forEach((day, i) => {
    if (hour >= day.minHour && hour <= day.maxHour) out.push(i);
  });
  return out;
};

// Nearest day index to `from` whose image range includes `hour`.
const nearestValidDay = (allDays, from, hour) => {
  for (let off = 0; off < allDays.length; off++) {
    const lo = from - off;
    const hi = from + off;
    if (lo >= 0 && isValidFrame(allDays[lo], hour)) return lo;
    if (hi < allDays.length && isValidFrame(allDays[hi], hour)) return hi;
  }
  return from;
};

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Shared look for the footer's control groups (mode, speed, zoom, latest):
// a dark solid block, with every button in it fading its background and text
// together on hover, at the same speed.
const CONTROL_GROUP = "bg-foreground/5";
const CONTROL_ITEM =
  "text-muted-foreground transition-colors duration-200 hover:bg-foreground/10 hover:text-foreground dark:hover:bg-foreground/10";
// Zoom buttons sit on the image, so they only brighten their text on hover,
// with no box behind it.
const ZOOM_ITEM =
  "text-muted-foreground transition-colors duration-200 hover:bg-transparent hover:text-foreground dark:hover:bg-transparent";
// Segmented-control items additionally fill in when selected.
const SEGMENT_ITEM = `${CONTROL_ITEM} data-[state=on]:bg-foreground/20 data-[state=on]:text-foreground data-[state=on]:hover:bg-foreground/20`;

// If the first image hasn't arrived by now, show the page anyway.
const READY_TIMEOUT_MS = 5000;

// Each press of a zoom button or key multiplies the zoom by this much.
const ZOOM_STEP = 1.5;

// How many preload requests run at once (browsers allow ~6 per host anyway).
const PRELOAD_CONCURRENCY = 6;
// Wait for the picker to settle before queueing a whole axis of images.
const PRELOAD_DELAY_MS = 150;

const SPEEDS = [
  { label: "1×", ms: 800 },
  { label: "4×", ms: 200 },
  { label: "8×", ms: 100 },
  { label: "16×", ms: 50 }
];

function App() {
  const allDays = useMemo(buildAllDays, []);
  const lastDayIdx = allDays.length - 1;

  // "days": fix the hour, scrub across days. "hours": fix the day, scrub hours.
  const [mode, setMode] = useState("days");

  // Single source of truth for the displayed frame.
  const [curDayIdx, setCurDayIdx] = useState(lastDayIdx);
  // Start on the newest frame: the last day, at its most recent hour.
  const [curHour, setCurHour] = useState(
    () => allDays[lastDayIdx]?.maxHour ?? START_HOUR
  );

  const [playing, setPlaying] = useState(false);
  const [speedIdx, setSpeedIdx] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);

  // The page stays hidden until the first image is ready. Then the image
  // fades in, with the controls following a beat behind it.
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setTimedOut(true), READY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, []);
  const ready = loaded || timedOut;
  // Width / height of the photos, so the frame can hug the image exactly.
  const [aspect, setAspect] = useState(16 / 9);
  // Rendered width of the image frame; the controls are set to the same width
  // so their edges line up with the image.
  const [frameWidth, setFrameWidth] = useState(null);

  // Frames (by URL) that we've learned have no image. Individual hourly
  // captures can be missing inside a day's nominal min/max range, so we probe
  // them via preloading and exclude the misses from scrubbing/playback rather
  // than dwelling on the "No image for this time" screen.
  // Zoom and pan of the image. Kept across frames so you can watch one part
  // of the scene change over time.
  const zoom = useZoomPan();
  const { zoomBy, reset: resetZoom } = zoom;
  const zoomScale = zoom.view.scale;

  useEffect(() => {
    const frame = zoom.stageRef.current;
    if (!frame) return undefined;
    const measure = () => setFrameWidth(frame.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [zoom.stageRef]);

  const [missing, setMissing] = useState(() => new Set());
  const markMissing = useCallback((url) => {
    if (!url) return;
    setMissing((prev) => {
      if (prev.has(url)) return prev;
      const next = new Set(prev);
      next.add(url);
      return next;
    });
  }, []);

  const safeDayIdx = clamp(curDayIdx, 0, lastDayIdx);
  const curDay = allDays[safeDayIdx];
  const currentUrl = curDay ? imageUrl(curDay, curHour) : null;

  // The list the scrubber/playback moves through, depending on mode. Days/hours
  // whose image is known to be missing are dropped so we skip straight past
  // gaps instead of showing a black frame.
  const activeDayIdxs = useMemo(
    () =>
      dayIdxsForHour(allDays, curHour).filter(
        (i) => !missing.has(imageUrl(allDays[i], curHour))
      ),
    [allDays, curHour, missing]
  );
  const activeHours = useMemo(
    () => hoursForDay(curDay).filter((h) => !missing.has(imageUrl(curDay, h))),
    [curDay, missing]
  );

  // The most recent frame that isn't known to be missing.
  const latest = useMemo(() => {
    for (let i = lastDayIdx; i >= 0; i--) {
      const day = allDays[i];
      for (let h = day.maxHour; h >= day.minHour; h--) {
        if (!missing.has(imageUrl(day, h))) return { dayIdx: i, hour: h };
      }
    }
    return null;
  }, [allDays, lastDayIdx, missing]);
  const atLatest =
    !!latest && safeDayIdx === latest.dayIdx && curHour === latest.hour;

  // True on first load and from pressing "Jump to latest", until an image
  // loads. The newest hour often
  // hasn't been uploaded yet, so while this is set a failed load steps back to
  // the next-newest frame instead of sideways along the scrubber.
  const seekingLatest = useRef(true);

  const jumpToLatest = useCallback(() => {
    if (!latest) return;
    seekingLatest.current = true;
    setPlaying(false);
    setCurDayIdx(latest.dayIdx);
    setCurHour(latest.hour);
  }, [latest]);

  const isDays = mode === "days";
  const scrubLen = isDays ? activeDayIdxs.length : activeHours.length;
  const scrubPos = isDays
    ? Math.max(0, activeDayIdxs.indexOf(safeDayIdx))
    : Math.max(0, activeHours.indexOf(curHour));

  // Clear the error state when the displayed image changes. `loaded` is left
  // alone on purpose: the <img> keeps showing the previous frame until the new
  // one is ready, so fast playback doesn't flash to black between frames.
  useEffect(() => {
    setErrored(false);
  }, [currentUrl]);

  // If the visible frame turns out to have no image, jump to the nearest frame
  // that does (searching outward along the active axis) so we never linger on
  // the "No image for this time" screen while scrubbing or playing.
  useEffect(() => {
    if (!errored) return;
    if (seekingLatest.current && latest) {
      setCurDayIdx(latest.dayIdx);
      setCurHour(latest.hour);
      return;
    }
    if (isDays) {
      const order = dayIdxsForHour(allDays, curHour);
      const pos = order.indexOf(safeDayIdx);
      for (let off = 1; off < order.length; off++) {
        const fwd = order[pos + off];
        if (fwd != null && !missing.has(imageUrl(allDays[fwd], curHour))) {
          setCurDayIdx(fwd);
          return;
        }
        const back = order[pos - off];
        if (back != null && !missing.has(imageUrl(allDays[back], curHour))) {
          setCurDayIdx(back);
          return;
        }
      }
    } else {
      const order = hoursForDay(curDay);
      const pos = order.indexOf(curHour);
      for (let off = 1; off < order.length; off++) {
        const fwd = order[pos + off];
        if (fwd != null && !missing.has(imageUrl(curDay, fwd))) {
          setCurHour(fwd);
          return;
        }
        const back = order[pos - off];
        if (back != null && !missing.has(imageUrl(curDay, back))) {
          setCurHour(back);
          return;
        }
      }
    }
  }, [errored, isDays, allDays, curDay, curHour, safeDayIdx, missing, latest]);

  // Preload every frame on the current axis (all days at this hour, or all
  // hours of this day) so pressing play finds them already downloaded.
  //
  // The preloader lives outside React state so that stepping through frames
  // never cancels or restarts downloads. It only re-targets when the axis
  // itself changes (mode, or the picker's hour/day).
  const preload = useRef({
    status: new Map(), // url -> "loading" | "loaded" | "missing"
    held: new Map(), // url -> Image, kept so the browser retains the data
    queue: [],
    active: 0
  });

  const pumpPreload = useCallback(() => {
    const p = preload.current;
    while (p.active < PRELOAD_CONCURRENCY && p.queue.length) {
      const src = p.queue.shift();
      if (p.status.has(src)) continue;
      p.status.set(src, "loading");
      p.active++;
      const img = new Image();
      const done = (ok) => {
        p.active--;
        p.status.set(src, ok ? "loaded" : "missing");
        if (!ok) {
          p.held.delete(src);
          markMissing(src);
        }
        pumpPreload();
      };
      img.onload = () => done(true);
      img.onerror = () => done(false);
      p.held.set(src, img);
      img.src = src;
    }
  }, [markMissing]);

  const currentUrlRef = useRef(currentUrl);
  currentUrlRef.current = currentUrl;

  const axisKey = isDays ? `h${curHour}` : `d${safeDayIdx}`;
  useEffect(() => {
    const p = preload.current;
    const urls = isDays
      ? dayIdxsForHour(allDays, curHour).map((i) =>
          imageUrl(allDays[i], curHour)
        )
      : hoursForDay(curDay).map((h) => imageUrl(curDay, h));

    // Stop queueing work for the axis we just left, and release its images.
    p.queue = [];
    const keep = new Set(urls);
    for (const url of [...p.held.keys()]) {
      if (!keep.has(url) && p.status.get(url) === "loaded") {
        p.held.delete(url);
        p.status.delete(url);
      }
    }

    // Load outward from the frame on screen, in playback order.
    const timer = setTimeout(() => {
      const start = Math.max(0, urls.indexOf(currentUrlRef.current));
      p.queue = [...urls.slice(start), ...urls.slice(0, start)].filter(
        (url) => !p.status.has(url)
      );
      pumpPreload();
    }, PRELOAD_DELAY_MS);
    return () => clearTimeout(timer);
    // curHour / curDay are covered by axisKey for the mode they matter in.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [axisKey, isDays, allDays, pumpPreload]);

  const goToPos = useCallback(
    (pos) => {
      seekingLatest.current = false;
      if (isDays) {
        const i = activeDayIdxs[pos];
        if (i != null) setCurDayIdx(i);
      } else {
        const h = activeHours[pos];
        if (h != null) setCurHour(h);
      }
    },
    [isDays, activeDayIdxs, activeHours]
  );

  // Playback timer — advances one frame along the active axis, looping.
  useEffect(() => {
    if (!playing || scrubLen < 2) return undefined;
    const id = setInterval(() => {
      if (isDays) {
        setCurDayIdx((prev) => {
          const pos = activeDayIdxs.indexOf(clamp(prev, 0, lastDayIdx));
          return activeDayIdxs[(pos + 1) % activeDayIdxs.length];
        });
      } else {
        setCurHour((prev) => {
          const pos = activeHours.indexOf(prev);
          return activeHours[(pos + 1) % activeHours.length];
        });
      }
    }, SPEEDS[speedIdx].ms);
    return () => clearInterval(id);
  }, [
    playing,
    speedIdx,
    scrubLen,
    isDays,
    activeDayIdxs,
    activeHours,
    lastDayIdx
  ]);

  const togglePlay = useCallback(() => setPlaying((p) => !p), []);

  const step = useCallback(
    (delta) => {
      setPlaying(false);
      goToPos(clamp(scrubPos + delta, 0, scrubLen - 1));
    },
    [goToPos, scrubPos, scrubLen]
  );

  // Picker: choose the hour (days mode). Keep the current day valid for it.
  const pickHour = useCallback(
    (h) => {
      seekingLatest.current = false;
      setPlaying(false);
      setCurHour(h);
      setCurDayIdx((prev) => {
        const i = clamp(prev, 0, lastDayIdx);
        return isValidFrame(allDays[i], h) ? i : nearestValidDay(allDays, i, h);
      });
    },
    [allDays, lastDayIdx]
  );

  // Picker: choose the day (hours mode). Keep the current hour valid for it.
  const pickDay = useCallback(
    (i) => {
      seekingLatest.current = false;
      setPlaying(false);
      setCurDayIdx(i);
      const day = allDays[i];
      setCurHour((prev) => clamp(prev, day.minHour, day.maxHour));
    },
    [allDays]
  );

  const switchMode = useCallback((m) => {
    if (!m) return;
    setPlaying(false);
    setMode(m);
  }, []);

  // Keyboard shortcuts. Left/right step the active axis; up/down nudge the
  // other (picker) axis; +/- zoom and 0 resets the zoom.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === " ") {
        e.preventDefault();
        togglePlay();
      } else if (e.key === "ArrowRight") {
        step(1);
      } else if (e.key === "ArrowLeft") {
        step(-1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (isDays) pickHour(clamp(curHour + 1, 0, 23));
        else pickDay(clamp(safeDayIdx + 1, 0, lastDayIdx));
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        if (isDays) pickHour(clamp(curHour - 1, 0, 23));
        else pickDay(clamp(safeDayIdx - 1, 0, lastDayIdx));
      } else if (e.metaKey || e.ctrlKey) {
        // Leave the browser's own zoom shortcuts alone.
      } else if (e.key === "+" || e.key === "=") {
        zoomBy(ZOOM_STEP);
      } else if (e.key === "-" || e.key === "_") {
        zoomBy(1 / ZOOM_STEP);
      } else if (e.key === "0") {
        resetZoom();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    togglePlay,
    step,
    isDays,
    pickHour,
    pickDay,
    curHour,
    safeDayIdx,
    lastDayIdx,
    zoomBy,
    resetZoom
  ]);

  return (
    <div className="flex h-dvh flex-col bg-background">
      {/* Image stage */}
      <div
        className={`flex min-h-0 flex-1 p-4 pb-2 transition-opacity duration-500 sm:p-6 sm:pb-3 ${
          ready ? "opacity-100" : "opacity-0"
        }`}
      >
        {/* Size container: the frame below is as large as fits at the photo's
            aspect ratio, so the rounded corners sit on the image itself. */}
        <div
          className="flex min-h-0 flex-1 items-center justify-center"
          style={{ containerType: "size" }}
        >
          <main
            ref={zoom.stageRef}
            {...zoom.stageProps}
            style={{
              aspectRatio: aspect,
              width: `min(100cqw, calc(100cqh * ${aspect}))`
            }}
            className={`relative touch-none overflow-hidden rounded-2xl bg-black/60 select-none ${
              zoomScale > 1
                ? zoom.dragging
                  ? "cursor-grabbing"
                  : "cursor-grab"
                : ""
            }`}
          >
            {currentUrl && (
              <img
                ref={zoom.imgRef}
                src={currentUrl}
                alt={curDay ? formatDay(curDay) : ""}
                onLoad={(e) => {
                  const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                  if (w && h) setAspect(w / h);
                  seekingLatest.current = false;
                  setLoaded(true);
                  setErrored(false);
                }}
                onError={() => {
                  setErrored(true);
                  markMissing(currentUrl);
                }}
                draggable={false}
                style={{
                  transform: `translate(${zoom.view.x}px, ${zoom.view.y}px) scale(${zoomScale})`
                }}
                className={`block h-full w-full object-contain transition-opacity duration-150 ${
                  loaded && !errored ? "opacity-100" : "opacity-0"
                }`}
              />
            )}

            {errored && (
              <div className="text-muted-foreground absolute inset-0 flex flex-col items-center justify-center gap-2 text-base">
                <ImageOff className="size-6" />
                No image for this time
              </div>
            )}
            {!loaded && !errored && currentUrl && (
              <div className="text-muted-foreground absolute inset-0 flex items-center justify-center text-base">
                Loading…
              </div>
            )}

            {/* Zoom controls, overlaid on the image */}
            <div
              data-zoom-ignore
              className="bg-background/80 absolute right-3 bottom-3 flex cursor-default items-center rounded-md backdrop-blur-sm [&_*]:cursor-default"
            >
              <Button
                variant="ghost"
                size="icon"
                className={`size-8 ${ZOOM_ITEM}`}
                onClick={() => zoomBy(1 / ZOOM_STEP)}
                disabled={zoomScale <= MIN_ZOOM}
                aria-label="Zoom out"
              >
                <Minus className="size-4" />
              </Button>
              <Button
                variant="ghost"
                className={`h-8 w-14 px-0 text-sm tabular-nums ${ZOOM_ITEM}`}
                onClick={resetZoom}
                disabled={zoomScale <= MIN_ZOOM}
                aria-label="Reset zoom"
              >
                {Math.round(zoomScale * 100)}%
              </Button>
              <Button
                variant="ghost"
                size="icon"
                className={`size-8 ${ZOOM_ITEM}`}
                onClick={() => zoomBy(ZOOM_STEP)}
                disabled={zoomScale >= MAX_ZOOM}
                aria-label="Zoom in"
              >
                <Plus className="size-4" />
              </Button>
            </div>
          </main>
        </div>
      </div>

      {/* Controls */}
      <footer
        className={`px-4 pt-2 pb-5 transition-opacity delay-150 duration-500 sm:px-6 sm:pb-6 ${
          ready ? "opacity-100" : "opacity-0"
        }`}
      >
        <div
          className="@container mx-auto flex max-w-full flex-col gap-4"
          style={{ width: frameWidth ? `max(${frameWidth}px, 20rem)` : "100%" }}
        >
          {/* Current date & time + mode toggle */}
          <div className="flex flex-col items-start gap-3 @3xl:flex-row @3xl:items-center @3xl:justify-between @3xl:gap-4">
            {curDay && (
              <div className="flex items-baseline gap-2 whitespace-nowrap tabular-nums">
                <span className="text-xl font-semibold tracking-tight @xl:text-2xl">
                  {formatDay(curDay)}, {curDay.y}
                </span>
                {/* In days mode the time slider below already shows the
                    hour; in hours mode that slider shows the day instead, so
                    this is the only place the time appears. */}
                {!isDays && (
                  <span className="text-muted-foreground text-base @xl:text-lg">
                    · {formatHour(curHour)}
                  </span>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <ToggleGroup
                type="single"
                value={mode}
                onValueChange={switchMode}
                className={CONTROL_GROUP}
                size="sm"
              >
                <ToggleGroupItem
                  value="days"
                  className={`px-3 text-sm ${SEGMENT_ITEM}`}
                >
                  Across days
                </ToggleGroupItem>
                <ToggleGroupItem
                  value="hours"
                  className={`px-3 text-sm ${SEGMENT_ITEM}`}
                >
                  Within a day
                </ToggleGroupItem>
              </ToggleGroup>

              {/* Jump to latest: only shown when there's somewhere to jump.
                  Last in the DOM so that on narrow layouts it trails the row
                  and nothing shifts when it disappears; first on wide ones. */}
              {latest && !atLatest && (
                <Button
                  variant="ghost"
                  className={`h-8 px-3 text-sm @3xl:order-first ${CONTROL_GROUP} ${CONTROL_ITEM}`}
                  onClick={jumpToLatest}
                >
                  Jump to latest
                </Button>
              )}
            </div>
          </div>

          {/* Transport + main scrubber (active axis) */}
          <div className="flex items-center gap-2 @xl:gap-4">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => step(-1)}
              disabled={scrubPos <= 0}
              aria-label={isDays ? "Previous day" : "Previous hour"}
            >
              <ChevronLeft className="size-5" />
            </Button>
            <Button
              size="icon"
              onClick={togglePlay}
              disabled={scrubLen < 2}
              aria-label={playing ? "Pause" : "Play"}
              className="size-11 rounded-full"
            >
              {playing ? (
                <Pause className="size-5 fill-current" />
              ) : (
                <Play className="size-5 fill-current" />
              )}
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => step(1)}
              disabled={scrubPos >= scrubLen - 1}
              aria-label={isDays ? "Next day" : "Next hour"}
            >
              <ChevronRight className="size-5" />
            </Button>

            <Slider
              value={[scrubPos]}
              min={0}
              max={Math.max(0, scrubLen - 1)}
              step={1}
              onValueChange={([v]) => {
                setPlaying(false);
                goToPos(v);
              }}
              className="flex-1"
            />
            {/* Frame count. An invisible copy of the widest value sizes the
                box, so the slider never resizes as the count changes; the
                text starts at the box's left edge, keeping the gap after the
                slider the same as the row below. */}
            <span className="text-muted-foreground grid text-base tabular-nums">
              <span aria-hidden className="invisible col-start-1 row-start-1">
                {scrubLen} / {scrubLen}
              </span>
              <span className="col-start-1 row-start-1">
                {scrubLen ? scrubPos + 1 : 0} / {scrubLen}
              </span>
            </span>
          </div>

          {/* Picker (the fixed axis) + speed */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
            <div className="flex min-w-0 flex-1 basis-full items-center gap-4 @xl:basis-0">
              <span className="text-muted-foreground w-14 text-sm font-medium tracking-wide uppercase">
                {isDays ? "Time" : "Day"}
              </span>
              {isDays ? (
                <Slider
                  value={[curHour]}
                  min={0}
                  max={23}
                  step={1}
                  onValueChange={([v]) => pickHour(v)}
                  className="flex-1"
                />
              ) : (
                <Slider
                  value={[safeDayIdx]}
                  min={0}
                  max={lastDayIdx}
                  step={1}
                  onValueChange={([v]) => pickDay(v)}
                  className="flex-1"
                />
              )}
              <span className="w-24 text-right text-base font-semibold tabular-nums @xl:text-left">
                {isDays
                  ? formatHour(curHour)
                  : curDay
                    ? formatDayShort(curDay)
                    : ""}
              </span>
            </div>

            <ToggleGroup
              type="single"
              value={String(speedIdx)}
              onValueChange={(v) => {
                if (v !== "") setSpeedIdx(Number(v));
              }}
              className={CONTROL_GROUP}
              size="sm"
            >
              {SPEEDS.map((s, i) => (
                <ToggleGroupItem
                  key={s.label}
                  value={String(i)}
                  aria-label={`Speed ${s.label}`}
                  className={`px-3 text-sm ${SEGMENT_ITEM}`}
                >
                  {s.label}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>
        </div>
      </footer>
    </div>
  );
}

export default App;
