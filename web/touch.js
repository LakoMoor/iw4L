// Mobile touch controls: ergonomic CoD Mobile–style overlay with strict native
// touch pointer isolation (so the left joystick NEVER rotates the camera) and
// frame-accurate menu tapping + D-pad menu navigation.

const canvas = document.getElementById("iw4l-canvas");

const KEY = {
  forward: ["KeyW", "w"],
  back: ["KeyS", "s"],
  left: ["KeyA", "a"],
  right: ["KeyD", "d"],
  jump: ["Space", " "],
  crouch: ["KeyC", "c"],
  reload: ["KeyR", "r"],
  use: ["KeyE", "e"],
  sprint: ["ShiftLeft", "Shift"],
  board: ["Tab", "Tab"],
  menu: ["Escape", "Escape"],
  melee: ["KeyV", "v"],
  grenade: ["KeyF", "f"],
  up: ["ArrowUp", "ArrowUp"],
  down: ["ArrowDown", "ArrowDown"],
  navLeft: ["ArrowLeft", "ArrowLeft"],
  navRight: ["ArrowRight", "ArrowRight"],
  enter: ["Enter", "Enter"],
};

let lookSpeed = Number(localStorage.getItem("iw4l.touchSens")) || 1.8;
if (!Number.isFinite(lookSpeed) || lookSpeed < 0.4 || lookSpeed > 5.0) lookSpeed = 1.8;

const keysDown = new Set();
let adsActive = false;
let shieldInstalled = false;

function vibrate(ms) {
  try { navigator.vibrate?.(ms); } catch {}
}

function key(name, down) {
  if (keysDown.has(name) === down) return;
  down ? keysDown.add(name) : keysDown.delete(name);
  const [code, k] = KEY[name];
  canvas.dispatchEvent(new KeyboardEvent(down ? "keydown" : "keyup", {
    code, key: k, bubbles: true, cancelable: true,
  }));
}

function tapKey(name, ms = 60) {
  key(name, true);
  setTimeout(() => key(name, false), ms);
}

function pointer(type, x, y, buttons, extra = {}) {
  canvas.dispatchEvent(new PointerEvent(type, {
    pointerType: "mouse",
    pointerId: 1,
    isPrimary: true,
    bubbles: true,
    cancelable: true,
    clientX: x,
    clientY: y,
    button: type === "pointermove" ? -1 : (extra.button ?? 0),
    buttons,
    ...extra,
  }));
}

function tapMouse(button, mask, ms = 50) {
  pointer("pointerdown", innerWidth / 2, innerHeight / 2, mask, { button });
  setTimeout(() => pointer("pointerup", innerWidth / 2, innerHeight / 2, 0, { button }), ms);
}

// Engine default binds MOUSE2 to +toggleads_throw (toggles on press).
function setAds(on, btnEl) {
  if (adsActive === on) return;
  adsActive = on;
  btnEl?.classList.toggle("on", on);
  tapMouse(2, 2);
}

// Capture-phase shield on window: prevents native browser touch PointerEvents
// from leaking to winit (which would otherwise treat left-stick drags as
// DeviceEvent::MouseMotion and rotate the camera, or fire duplicate menu clicks).
function installTouchPointerShield() {
  if (shieldInstalled) return;
  shieldInstalled = true;
  const block = (e) => {
    if (!e.isTrusted || e.pointerType !== "touch") return;
    const t = e.target;
    if (!(t instanceof Element)) return;
    // Allow normal clicks on HTML buttons/inputs/drawer/gate UI.
    if (t.closest("#drawer, #hud-bar, #gate, #aim-banner, #touch .topbar, #touch .menu-nav")) return;
    // Block native touch PointerEvents on canvas & game touch zones from reaching winit.
    if (t === canvas || t.closest("#touch")) {
      e.stopImmediatePropagation();
    }
  };
  for (const ev of ["pointerdown", "pointermove", "pointerup", "pointercancel", "gotpointercapture", "lostpointercapture"]) {
    window.addEventListener(ev, block, { capture: true });
  }
}

let mode = "menu";
let root, stickBase, knobEl, sprintDot, modeBtn, adsBtn, sensLabel;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function build() {
  installTouchPointerShield();

  const css = document.createElement("style");
  css.textContent = `
  #touch{
    position:fixed;inset:0;z-index:20;pointer-events:none;
    touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;
  }
  #touch *{touch-action:none;box-sizing:border-box}
  #touch .zone{position:absolute;pointer-events:auto}

  /* Left half: floating joystick zone */
  #touch .stick-zone{left:0;top:14%;width:44%;height:86%}
  #touch .stick-base{
    position:absolute;left:max(18px,env(safe-area-inset-left));bottom:max(20px,env(safe-area-inset-bottom));
    width:clamp(112px,26vh,148px);height:clamp(112px,26vh,148px);
    border-radius:50%;border:2px solid rgba(240,163,10,.45);
    background:rgba(10,12,8,.34);pointer-events:none;
    backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);
    transition:opacity .15s;opacity:.75;
  }
  #touch .stick-base.active{opacity:1;border-color:rgba(240,163,10,.9);box-shadow:0 0 18px rgba(240,163,10,.2)}
  #touch .knob{
    position:absolute;left:50%;top:50%;width:42%;height:42%;margin:-21%;
    border-radius:50%;background:radial-gradient(circle at 35% 35%,rgba(255,205,96,.85),rgba(240,163,10,.65));
    border:2px solid #ffd37a;box-shadow:0 2px 10px rgba(0,0,0,.45);
  }
  #touch .sprint-dot{
    position:absolute;left:50%;top:-24px;transform:translateX(-50%);
    font:700 10px/1 "Exo 2",system-ui,sans-serif;letter-spacing:.1em;
    color:#f0a30a;opacity:.35;white-space:nowrap;
  }
  #touch .sprint-dot.on{opacity:1;text-shadow:0 0 8px #f0a30a}

  /* Right half: touch look zone */
  #touch .look{right:0;top:12%;width:56%;height:88%}
  #touch .look-top{display:none}

  /* Glassmorphic action buttons */
  #touch .tbtn{
    position:absolute;pointer-events:auto;border-radius:50%;
    width:clamp(46px,11.5vh,60px);height:clamp(46px,11.5vh,60px);
    border:1.5px solid rgba(240,163,10,.62);background:rgba(10,12,8,.56);
    color:#f3f4eb;font:700 clamp(10px,2vh,12px)/1 "Exo 2",system-ui,sans-serif;
    letter-spacing:.04em;display:grid;place-items:center;text-align:center;
    backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);
    box-shadow:0 2px 10px rgba(0,0,0,.35);
    transition:transform .07s,background .07s;
  }
  #touch .tbtn.on{background:rgba(240,163,10,.88);color:#140e00;border-color:#ffe09c;transform:scale(.93)}

  /* Primary right FIRE button (large, supports drag-to-aim) */
  #touch .fire-r{
    right:calc(max(16px,env(safe-area-inset-right)) + 12px);
    bottom:calc(max(16px,env(safe-area-inset-bottom)) + 68px);
    width:clamp(70px,17vh,90px);height:clamp(70px,17vh,90px);
    border:2px solid #f0a30a;background:rgba(240,163,10,.24);font-size:clamp(12px,2.4vh,15px);
  }
  /* Secondary left FIRE button (hipfire while aiming with right thumb) */
  #touch .fire-l{
    left:calc(max(16px,env(safe-area-inset-left)) + 8px);
    top:calc(max(12px,env(safe-area-inset-top)) + 52px);
    width:clamp(54px,13vh,66px);height:clamp(54px,13vh,66px);
    border-color:rgba(240,163,10,.82);background:rgba(240,163,10,.2);
  }
  /* Ergonomic right-thumb arc around FIRE */
  #touch .aim{
    right:calc(max(16px,env(safe-area-inset-right)) + 114px);
    bottom:calc(max(16px,env(safe-area-inset-bottom)) + 112px);
  }
  #touch .jump{
    right:calc(max(16px,env(safe-area-inset-right)) + 10px);
    bottom:calc(max(16px,env(safe-area-inset-bottom)) + 170px);
  }
  #touch .crouch{
    right:calc(max(16px,env(safe-area-inset-right)) + 92px);
    bottom:calc(max(16px,env(safe-area-inset-bottom)) + 12px);
  }
  #touch .reload{
    right:calc(max(16px,env(safe-area-inset-right)) + 162px);
    bottom:calc(max(16px,env(safe-area-inset-bottom)) + 44px);
  }
  #touch .melee{
    right:calc(max(16px,env(safe-area-inset-right)) + 84px);
    bottom:calc(max(16px,env(safe-area-inset-bottom)) + 188px);
  }
  #touch .grenade{
    right:calc(max(16px,env(safe-area-inset-right)) + 180px);
    bottom:calc(max(16px,env(safe-area-inset-bottom)) + 116px);
  }
  #touch .use{
    right:calc(max(16px,env(safe-area-inset-right)) + 236px);
    bottom:calc(max(16px,env(safe-area-inset-bottom)) + 44px);
  }
  #touch .weapon{
    left:50%;transform:translateX(-50%);
    bottom:calc(max(10px,env(safe-area-inset-bottom)) + 8px);
    width:auto;height:36px;padding:0 16px;border-radius:18px;
  }

  /* Compact top-left utility bar */
  #touch .topbar{
    position:absolute;left:max(8px,env(safe-area-inset-left));top:max(8px,env(safe-area-inset-top));
    display:flex;gap:5px;align-items:center;pointer-events:auto;flex-wrap:wrap;
  }
  #touch .pill{
    padding:6px 10px;border-radius:6px;border:1px solid rgba(240,163,10,.65);
    background:rgba(10,12,8,.78);color:#f0a30a;font:600 12px/1 "Exo 2",system-ui,sans-serif;
    backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);
  }
  #touch .pill:active{background:#f0a30a;color:#150e00}
  #touch .sens-txt{color:#e9eadf;font:600 11px/1 ui-monospace,Consolas,monospace;padding:0 2px}

  /* Menu mode: direct tap zone + bottom D-pad navigation helper */
  #touch .menu-zone{inset:44px 0 64px 0}
  #touch .menu-nav{
    position:absolute;left:50%;transform:translateX(-50%);
    bottom:max(10px,env(safe-area-inset-bottom));
    display:flex;gap:6px;align-items:center;pointer-events:auto;
    background:rgba(10,12,8,.84);border:1px solid rgba(240,163,10,.55);
    border-radius:999px;padding:6px 10px;
    backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);
    box-shadow:0 4px 18px rgba(0,0,0,.5);
  }
  #touch .menu-nav button{
    border:1px solid rgba(240,163,10,.45);background:rgba(240,163,10,.12);
    color:#f3f4eb;border-radius:999px;padding:8px 12px;min-width:38px;
    font:700 12px/1 "Exo 2",system-ui,sans-serif;cursor:pointer;
  }
  #touch .menu-nav button.primary{background:#f0a30a;color:#150e00;border-color:#ffd37a}
  #touch .menu-nav button:active{transform:scale(.93)}

  #touch[data-mode=menu] .game,
  #touch[data-mode=game] .menu-zone,
  #touch[data-mode=game] .menu-nav{display:none}

  /* Portrait phone layout */
  @media (orientation: portrait) {
    #touch .look-top{display:block;left:0;top:44px;width:100%;height:46%}
    #touch .look{right:0;top:44px;width:54%;height:calc(100% - 44px)}
    #touch .stick-zone{left:0;top:50%;width:46%;height:50%}
    #touch .stick-base{
      left:max(12px,env(safe-area-inset-left));
      bottom:calc(max(16px,env(safe-area-inset-bottom)) + 12px);
      width:112px;height:112px;
    }
    #touch .tbtn{width:46px;height:46px;font-size:10px}
    #touch .fire-l{
      left:max(12px,env(safe-area-inset-left));top:auto;
      bottom:calc(max(16px,env(safe-area-inset-bottom)) + 162px);
      width:54px;height:54px;font-size:11px;
    }
    #touch .weapon{
      left:auto;transform:none;
      right:max(10px,env(safe-area-inset-right));
      bottom:calc(max(12px,env(safe-area-inset-bottom)) + 4px);
      width:74px;height:36px;padding:0 8px;border-radius:18px;font-size:10px;
    }
    #touch .fire-r{
      right:max(10px,env(safe-area-inset-right));
      bottom:calc(max(12px,env(safe-area-inset-bottom)) + 50px);
      width:74px;height:74px;font-size:13px;
    }
    #touch .jump{
      right:max(14px,env(safe-area-inset-right));
      bottom:calc(max(12px,env(safe-area-inset-bottom)) + 136px);
      width:48px;height:48px;
    }
    #touch .melee{
      right:max(16px,env(safe-area-inset-right));
      bottom:calc(max(12px,env(safe-area-inset-bottom)) + 194px);
      width:44px;height:44px;
    }
    #touch .crouch{
      right:calc(max(10px,env(safe-area-inset-right)) + 84px);
      bottom:calc(max(12px,env(safe-area-inset-bottom)) + 6px);
      width:46px;height:46px;
    }
    #touch .aim{
      right:calc(max(10px,env(safe-area-inset-right)) + 84px);
      bottom:calc(max(12px,env(safe-area-inset-bottom)) + 64px);
      width:50px;height:50px;font-size:11px;
    }
    #touch .reload{
      right:calc(max(10px,env(safe-area-inset-right)) + 84px);
      bottom:calc(max(12px,env(safe-area-inset-bottom)) + 126px);
      width:46px;height:46px;
    }
    #touch .grenade{
      right:calc(max(10px,env(safe-area-inset-right)) + 84px);
      bottom:calc(max(12px,env(safe-area-inset-bottom)) + 184px);
      width:44px;height:44px;
    }
    #touch .use{
      right:calc(max(10px,env(safe-area-inset-right)) + 142px);
      bottom:calc(max(12px,env(safe-area-inset-bottom)) + 66px);
      width:44px;height:44px;
    }
    #touch .topbar{gap:4px;max-width:62vw}
    #touch .pill{padding:5px 7px;font-size:11px}
  }
  `;
  document.head.appendChild(css);

  root = el("div");
  root.id = "touch";
  root.dataset.mode = mode;

  // ---- Menu mode: accurate canvas-mapped tap + hover ----
  const menu = el("div", "zone menu-zone");
  let menuTouchId = null;
  let sx = 0, sy = 0, moved = false;

  function toCanvasCoords(t) {
    const r = canvas.getBoundingClientRect();
    const x = Math.max(r.left, Math.min(r.right, t.clientX));
    const y = Math.max(r.top, Math.min(r.bottom, t.clientY));
    return [x, y];
  }

  menu.addEventListener("touchstart", (e) => {
    if (menuTouchId !== null) return;
    e.preventDefault();
    e.stopPropagation();
    const t = e.changedTouches[0];
    menuTouchId = t.identifier;
    sx = t.clientX;
    sy = t.clientY;
    moved = false;
    const [x, y] = toCanvasCoords(t);
    pointer("pointermove", x, y, 0);
  }, { passive: false });

  menu.addEventListener("touchmove", (e) => {
    e.preventDefault();
    e.stopPropagation();
    for (const t of e.changedTouches) {
      if (t.identifier !== menuTouchId) continue;
      if (Math.hypot(t.clientX - sx, t.clientY - sy) > 16) moved = true;
      const [x, y] = toCanvasCoords(t);
      pointer("pointermove", x, y, 0);
    }
  }, { passive: false });

  const endMenu = (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier !== menuTouchId) continue;
      e.preventDefault();
      e.stopPropagation();
      menuTouchId = null;
      if (!moved) {
        const [x, y] = toCanvasCoords(t);
        pointer("pointermove", x, y, 0);
        // Wait 1 frame so Bevy updates Window.cursor_position before the click!
        requestAnimationFrame(() => {
          pointer("pointerdown", x, y, 1, { button: 0 });
          requestAnimationFrame(() => pointer("pointerup", x, y, 0, { button: 0 }));
        });
      }
    }
  };
  menu.addEventListener("touchend", endMenu, { passive: false });
  menu.addEventListener("touchcancel", endMenu, { passive: false });
  root.appendChild(menu);

  // Bottom menu D-pad strip for effortless navigation on small phones
  const menuNav = el("div", "menu-nav");
  const navBtn = (label, keyName, cls = "") => {
    const b = el("button", cls, label);
    b.type = "button";
    b.addEventListener("click", () => { vibrate(6); tapKey(keyName); });
    return b;
  };
  menuNav.append(
    navBtn("▲", "up"),
    navBtn("▼", "down"),
    navBtn("◀", "navLeft"),
    navBtn("▶", "navRight"),
    navBtn("OK", "enter", "primary"),
    navBtn("BACK", "menu")
  );
  root.appendChild(menuNav);

  // ---- Game mode: floating left joystick (100% isolated from camera) ----
  const stickZone = el("div", "zone stick-zone game");
  stickBase = el("div", "stick-base game");
  knobEl = el("div", "knob");
  sprintDot = el("div", "sprint-dot", "SPRINT");
  stickBase.append(knobEl, sprintDot);
  root.append(stickZone, stickBase);

  let stickId = null;
  let stickOriginX = 0, stickOriginY = 0;

  const updateStick = (t) => {
    const r = stickBase.getBoundingClientRect();
    const radius = r.width / 2;
    const dx = (t.clientX - stickOriginX) / radius;
    const dy = (t.clientY - stickOriginY) / radius;
    const len = Math.hypot(dx, dy);
    const clampedLen = Math.min(len, 1);
    const nx = len > 0 ? (dx / len) * clampedLen : 0;
    const ny = len > 0 ? (dy / len) * clampedLen : 0;
    knobEl.style.transform = `translate(${nx * radius * 0.62}px,${ny * radius * 0.62}px)`;

    const dead = 0.22;
    const forward = dy < -dead;
    const sprinting = dy < -1.05 && Math.abs(dx) < 0.65;
    key("forward", forward);
    key("back", dy > dead);
    key("left", dx < -dead);
    key("right", dx > dead);
    key("sprint", sprinting);
    sprintDot.classList.toggle("on", sprinting);
    if (sprinting && adsActive) setAds(false, adsBtn);
  };

  const stopStick = () => {
    stickId = null;
    stickBase.classList.remove("active");
    stickBase.style.left = "";
    stickBase.style.top = "";
    stickBase.style.bottom = "";
    knobEl.style.transform = "";
    sprintDot.classList.remove("on");
    ["forward", "back", "left", "right", "sprint"].forEach((k) => key(k, false));
  };

  stickZone.addEventListener("touchstart", (e) => {
    if (stickId !== null) return;
    e.preventDefault();
    e.stopPropagation();
    const t = e.changedTouches[0];
    stickId = t.identifier;
    const size = stickBase.getBoundingClientRect().width || 120;
    const half = size / 2;
    const portrait = innerHeight > innerWidth;
    const minTop = portrait ? innerHeight * 0.50 + half : half + 56;
    stickOriginX = Math.max(half + 8, Math.min(t.clientX, innerWidth * 0.44 - half));
    stickOriginY = Math.max(minTop, Math.min(t.clientY, innerHeight - half - 10));
    stickBase.style.left = (stickOriginX - half) + "px";
    stickBase.style.top = (stickOriginY - half) + "px";
    stickBase.style.bottom = "auto";
    stickBase.classList.add("active");
    updateStick(t);
  }, { passive: false });

  stickZone.addEventListener("touchmove", (e) => {
    e.preventDefault();
    e.stopPropagation();
    for (const t of e.changedTouches) {
      if (t.identifier === stickId) updateStick(t);
    }
  }, { passive: false });

  const endStick = (e) => {
    e.stopPropagation();
    for (const t of e.changedTouches) {
      if (t.identifier === stickId) stopStick();
    }
  };
  stickZone.addEventListener("touchend", endStick);
  stickZone.addEventListener("touchcancel", endStick);

  // ---- Game mode: touch-look zones (right side + upper screen in portrait) ----
  const look = el("div", "zone look game");
  const lookTop = el("div", "zone look-top game");
  let lookId = null, lx = 0, ly = 0;

  function sendLookDelta(dx, dy, buttons = 0) {
    const mult = adsActive ? lookSpeed * 0.65 : lookSpeed;
    pointer("pointermove", innerWidth / 2, innerHeight / 2, buttons, {
      movementX: dx * mult,
      movementY: dy * mult,
    });
  }

  const startLook = (e) => {
    if (lookId !== null) return;
    e.preventDefault();
    e.stopPropagation();
    const t = e.changedTouches[0];
    lookId = t.identifier;
    lx = t.clientX;
    ly = t.clientY;
  };
  const moveLook = (e) => {
    e.preventDefault();
    e.stopPropagation();
    for (const t of e.changedTouches) {
      if (t.identifier !== lookId) continue;
      sendLookDelta(t.clientX - lx, t.clientY - ly, adsActive ? 2 : 0);
      lx = t.clientX;
      ly = t.clientY;
    }
  };
  const endLook = (e) => {
    e.stopPropagation();
    for (const t of e.changedTouches) {
      if (t.identifier === lookId) lookId = null;
    }
  };
  for (const z of [lookTop, look]) {
    z.addEventListener("touchstart", startLook, { passive: false });
    z.addEventListener("touchmove", moveLook, { passive: false });
    z.addEventListener("touchend", endLook);
    z.addEventListener("touchcancel", endLook);
    root.appendChild(z);
  }

  // ---- Multi-touch-safe action buttons ----
  let fireCount = 0;
  function fireDown() {
    fireCount++;
    if (fireCount === 1) {
      vibrate(10);
      pointer("pointerdown", innerWidth / 2, innerHeight / 2, adsActive ? 3 : 1, { button: 0 });
    }
  }
  function fireUp() {
    fireCount = Math.max(0, fireCount - 1);
    if (fireCount === 0) {
      pointer("pointerup", innerWidth / 2, innerHeight / 2, adsActive ? 2 : 0, { button: 0 });
    }
  }

  // Right FIRE button: supports hold + drag-to-aim simultaneously
  {
    const b = el("div", "tbtn game fire-r", "FIRE");
    let fid = null, fx = 0, fy = 0;
    b.addEventListener("touchstart", (e) => {
      if (fid !== null) return;
      e.preventDefault();
      e.stopPropagation();
      const t = e.changedTouches[0];
      fid = t.identifier;
      fx = t.clientX;
      fy = t.clientY;
      b.classList.add("on");
      fireDown();
    }, { passive: false });
    b.addEventListener("touchmove", (e) => {
      e.preventDefault();
      e.stopPropagation();
      for (const t of e.changedTouches) {
        if (t.identifier !== fid) continue;
        sendLookDelta(t.clientX - fx, t.clientY - fy, adsActive ? 3 : 1);
        fx = t.clientX;
        fy = t.clientY;
      }
    }, { passive: false });
    const endFire = (e) => {
      e.stopPropagation();
      for (const t of e.changedTouches) {
        if (t.identifier !== fid) continue;
        e.preventDefault();
        fid = null;
        b.classList.remove("on");
        fireUp();
      }
    };
    b.addEventListener("touchend", endFire, { passive: false });
    b.addEventListener("touchcancel", endFire, { passive: false });
    root.appendChild(b);
  }

  const holdBtn = (cls, label, onDown, onUp) => {
    const b = el("div", "tbtn game " + cls, label);
    let tid = null;
    b.addEventListener("touchstart", (e) => {
      if (tid !== null) return;
      e.preventDefault();
      e.stopPropagation();
      tid = e.changedTouches[0].identifier;
      b.classList.add("on");
      vibrate(8);
      onDown();
    }, { passive: false });
    const end = (e) => {
      e.stopPropagation();
      for (const t of e.changedTouches) {
        if (t.identifier !== tid) continue;
        e.preventDefault();
        tid = null;
        b.classList.remove("on");
        onUp();
      }
    };
    b.addEventListener("touchend", end, { passive: false });
    b.addEventListener("touchcancel", end, { passive: false });
    root.appendChild(b);
    return b;
  };

  holdBtn("fire-l", "FIRE", fireDown, fireUp);

  adsBtn = el("div", "tbtn game aim", "ADS");
  adsBtn.addEventListener("touchstart", (e) => {
    e.preventDefault();
    e.stopPropagation();
    vibrate(8);
    setAds(!adsActive, adsBtn);
  }, { passive: false });
  root.appendChild(adsBtn);

  const keyBtn = (cls, label, name, extra) => holdBtn(
    cls,
    label,
    () => { if (extra) extra(); key(name, true); },
    () => key(name, false)
  );
  keyBtn("jump", "JUMP", "jump");
  keyBtn("crouch", "CROUCH", "crouch");
  keyBtn("reload", "RELOAD", "reload", () => { if (adsActive) setAds(false, adsBtn); });
  keyBtn("use", "USE", "use");
  holdBtn("weapon", "SWAP", () => {
    if (adsActive) setAds(false, adsBtn);
    tapMouse(1, 4);
  }, () => {});
  keyBtn("grenade", "NADE", "grenade");
  keyBtn("melee", "KNIFE", "melee");

  // ---- Top-left compact utility bar ----
  const topbar = el("div", "topbar");
  modeBtn = el("button", "pill", "Menu");
  modeBtn.type = "button";
  modeBtn.addEventListener("click", () => setMode(mode === "menu" ? "game" : "menu"));

  const pauseBtn = el("button", "pill", "Pause");
  pauseBtn.type = "button";
  pauseBtn.addEventListener("click", () => {
    if (adsActive) setAds(false, adsBtn);
    tapKey("menu");
  });

  const tabBtn = el("button", "pill game", "Score");
  tabBtn.type = "button";
  let tabId = null;
  tabBtn.addEventListener("touchstart", (e) => {
    if (tabId !== null) return;
    e.preventDefault();
    e.stopPropagation();
    tabId = e.changedTouches[0].identifier;
    key("board", true);
  }, { passive: false });
  const endTab = (e) => {
    e.stopPropagation();
    for (const t of e.changedTouches) {
      if (t.identifier !== tabId) continue;
      tabId = null;
      key("board", false);
    }
  };
  tabBtn.addEventListener("touchend", endTab);
  tabBtn.addEventListener("touchcancel", endTab);

  const sensMinus = el("button", "pill game", "Sens −");
  sensMinus.type = "button";
  sensLabel = el("span", "sens-txt game", lookSpeed.toFixed(1));
  const sensPlus = el("button", "pill game", "+");
  sensPlus.type = "button";
  const updateSens = (delta) => {
    lookSpeed = Math.max(0.5, Math.min(4.5, Math.round((lookSpeed + delta) * 10) / 10));
    localStorage.setItem("iw4l.touchSens", String(lookSpeed));
    sensLabel.textContent = lookSpeed.toFixed(1);
  };
  sensMinus.addEventListener("click", () => updateSens(-0.2));
  sensPlus.addEventListener("click", () => updateSens(0.2));

  topbar.append(modeBtn, pauseBtn, tabBtn, sensMinus, sensLabel, sensPlus);
  root.appendChild(topbar);

  document.body.appendChild(root);
}

/** The page switches layouts when the engine reports a spawn or a menu. */
export function setTouchMode(next) {
  if (root && next !== mode) setMode(next);
}

/** Keep mobile ADS button highlight & sensitivity synced with actual engine ADS state. */
export function syncAdsState(engineAds) {
  if (!root || adsActive === Boolean(engineAds)) return;
  adsActive = Boolean(engineAds);
  adsBtn?.classList.toggle("on", adsActive);
}

function setMode(next) {
  mode = next;
  root.dataset.mode = mode;
  modeBtn.textContent = mode === "menu" ? "Menu" : "Game";
  if (mode === "menu") {
    if (adsActive) setAds(false, adsBtn);
    for (const k of [...keysDown]) key(k, false);
  }
}

/** Start the overlay once the game is on screen. Returns true on touch devices. */
export function enableTouch({ force = false } = {}) {
  const coarse = matchMedia("(pointer: coarse)").matches || navigator.maxTouchPoints > 0;
  if (!coarse && !force) return false;
  if (!root) build();
  document.documentElement.requestFullscreen?.().catch(() => {});
  return true;
}
