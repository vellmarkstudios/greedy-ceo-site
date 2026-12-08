/* Greedy CEO — capa de plataforma para la versión web (CrazyGames / Poki / web).
 *
 * build.mjs inyecta antes de este archivo:
 *   window.GREEDY_PLATFORM = 'crazygames' | 'poki' | 'web'
 * y el <script> del SDK de la plataforma (si corresponde).
 *
 * El juego (www/index.html) no se modifica a mano: build.mjs llama a
 * GreedyPlatform.patchGame() justo antes del init() del juego, y desde aquí
 * se envuelven las funciones globales que necesitan otro comportamiento en web.
 */
(function () {
  'use strict';

  const NAME = window.GREEDY_PLATFORM || 'web';
  // Compras con Stripe en la web propia e itch.io (servidor: functions/index.js). Apagado hasta publicar el servidor.
  const STRIPE_WEB_ENABLED = true;
  const STRIPE_CHECKOUT_URL = 'https://us-central1-greedy-ceo.cloudfunctions.net/createCheckout';
  const STRIPE_PORTAL_URL = 'https://us-central1-greedy-ceo.cloudfunctions.net/billingPortal';
  const STRIPE_ON = NAME === 'web' && STRIPE_WEB_ENABLED;
  // Clase por plataforma (ej. gc-p-web): el login con Google solo se muestra en la web propia e itch.io.
  try { document.documentElement.classList.add('gc-p-' + NAME); } catch (e) {}
  const MIDGAME_MIN_INTERVAL_MS = 3 * 60 * 1000; // CrazyGames usa 3 min; Poki tiene su propio límite

  // ---------- localStorage seguro (modo incógnito / storage bloqueado) ----------
  let storageIsMemory = false;
  (function ensureStorage() {
    try {
      const k = '__greedy_ls_test__';
      window.localStorage.setItem(k, '1');
      window.localStorage.removeItem(k);
    } catch (e) {
      storageIsMemory = true;
      const mem = {};
      const shim = {
        getItem: (key) => (Object.prototype.hasOwnProperty.call(mem, key) ? mem[key] : null),
        setItem: (key, val) => { mem[key] = String(val); },
        removeItem: (key) => { delete mem[key]; },
        clear: () => { Object.keys(mem).forEach((key) => delete mem[key]); },
        key: (i) => Object.keys(mem)[i] || null,
        get length() { return Object.keys(mem).length; },
      };
      try { Object.defineProperty(window, 'localStorage', { value: shim, configurable: true }); } catch (e2) {}
      console.warn('[platform] localStorage no disponible: el progreso no se guardará al cerrar');
    }
  })();

  // ---------- Una sola pestaña con el juego ----------
  // Dos pestañas comparten el guardado: la vieja pagaba "bienvenido de vuelta" por el tiempo jugado en la
  // otra y su autoguardado pisaba el progreso de la nueva (compras, prestigio). Juega la última pestaña
  // abierta; la otra guarda una última vez y pasa a tab-locked.html ("Jugar aquí"), así deja de guardar y
  // de procesar regalos y ataques en línea.
  let bootSave = null; // la partida que leyó esta pestaña al arrancar (ver patchGame)
  let bootRead = false; // ya la leyó (antes de eso, un guardado de otra pestaña igual entra en la carga)
  if (!storageIsMemory) {
    const bootAt = Date.now();
    // Guardado final de la pestaña vieja que llegó después de que esta leyó la partida: recargar una vez.
    window.addEventListener('storage', (e) => {
      if (!bootRead || window._gceoTabLocked || e.key !== saveKey() || !e.newValue || e.newValue === bootSave || Date.now() - bootAt > 8000) return; // bloqueada: no volver a tomar el juego
      try {
        const prev = Number(sessionStorage.getItem('gceo_tab_reloaded')) || 0;
        if (Date.now() - prev < 15000) return; // una sola vez (la marca vale 15 s)
        sessionStorage.setItem('gceo_tab_reloaded', String(Date.now()));
      } catch (err) { return; }
      window._gceoTabLocked = true;
      try { window.save = function () {}; } catch (err) {} // no pisarla al salir
      try { window.cloudSave = async function () { return false; }; } catch (err) {}
      location.reload();
    });
    const TAB_KEY = 'gceo_web_active_tab';
    const TAB_ID = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    try { window.localStorage.setItem(TAB_KEY, TAB_ID); } catch (e) {}
    window.addEventListener('storage', (e) => {
      if (e.key !== TAB_KEY || !e.newValue || e.newValue === TAB_ID || window._gceoTabLocked) return;
      window._gceoTabLocked = true;
      // Último guardado, solo si la otra pestaña se abrió recién (su ID empieza con la hora). Si es de hace
      // rato, esta estuvo dormida (p. ej. Safari) y su progreso es más viejo: no pisar el de la otra.
      const otherAt = parseInt(String(e.newValue).split('-')[0], 36) || 0;
      if (otherAt > 0 && Date.now() - otherAt < 8000) {
        try { if (typeof save === 'function') save(); } catch (err) {}
      }
      // Y nada más al salir (pagehide guardaba / subía a la nube esta partida otra vez).
      try { window.save = function () {}; } catch (err) {}
      try { window.cloudSave = async function () { return false; }; } catch (err) {}
      try { sessionStorage.setItem('gceo_return_url', location.href); } catch (err) {}
      location.replace('tab-locked.html');
    });
  }

  const safe = (fn) => { try { return fn(); } catch (e) { console.warn('[platform]', e); } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const es = () => (typeof currentLang !== 'undefined' && currentLang === 'es');

  // ---------- Adaptadores por plataforma ----------
  const cg = () => window.CrazyGames && window.CrazyGames.SDK;

  const adapters = {
    crazygames: {
      async init() {
        if (!cg()) throw new Error('CrazyGames SDK no cargó');
        await cg().init();
        try { cg().game.loadingStart(); } catch (e) {}
      },
      loadingDone() { cg().game.loadingStop(); },
      gameplayStart() { cg().game.gameplayStart(); },
      gameplayStop() { cg().game.gameplayStop(); },
      happytime() { cg().game.happytime(); },
      // Promise<boolean>: true si el anuncio terminó (dar recompensa)
      showAd(type) {
        return new Promise((resolve) => {
          cg().ad.requestAd(type === 'rewarded' ? 'rewarded' : 'midgame', {
            adStarted: () => onAdStart(),
            adFinished: () => { onAdEnd(); resolve(true); },
            adError: (err) => {
              console.warn('[platform] ad error', err);
              if (err && err.code === 'adsDisabled') safe(() => portalAdsOff()); // lanzamiento sin anuncios
              onAdEnd(); resolve(false);
            },
          });
        });
      },
      async inviteLink(ref) { return await cg().game.inviteLink({ ref }); },
      inviteParam(key) { return cg().game.getInviteParam(key); },
      async username() {
        if (!cg().user || !cg().user.isUserAccountAvailable) return null;
        const u = await cg().user.getUser();
        return u && u.username ? u.username : null;
      },
      openExternalLink(url) { window.open(url, '_blank', 'noopener'); },
      // Ajuste "sin chat" de CrazyGames (requisito: el juego debe respetarlo).
      chatDisabled() {
        try { return !!(cg().game.settings && cg().game.settings.disableChat); } catch (e) { return false; }
      },
      // Idioma del jugador según CrazyGames (requisito: usarlo; si no hay, inglés).
      locale() {
        // Solo en CrazyGames de verdad (en local el SDK inventa 'en-US' aunque el navegador esté en español).
        try { return cg().environment === 'crazygames' ? String((cg().user.systemInfo || {}).locale || '') : ''; } catch (e) { return ''; }
      },
      adsAllowed() {
        try {
          const p = cg().ad.initInfo.adsAllowedByPlacement;
          return !(p && p.rewarded && p.rewarded.allowed === false);
        } catch (e) { return true; } // sin el dato: como siempre
      },
      platformMuted() {
        try { return !!(cg().game.settings && cg().game.settings.muteAudio); } catch (e) { return false; }
      },
      onSettingsChange(cb) {
        try { cg().game.addSettingsChangeListener(() => cb()); } catch (e) {}
      },
      // Cuenta de CrazyGames: guarda qué playerId (partida de Firebase) es suya y su clave,
      // para cargar la misma partida en cualquier computadora o celular donde inicie sesión.
      account: {
        async user() {
          if (!cg().user || !cg().user.isUserAccountAvailable) return null;
          return await cg().user.getUser();
        },
        async get(key) { return await cg().data.getItem(key); },
        async set(key, value) { await cg().data.setItem(key, value); },
        onLogin(cb) {
          try { cg().user.addAuthListener((user) => { if (user) cb(user); }); } catch (e) {}
        },
      },
    },

    poki: {
      async init() {
        if (!window.PokiSDK) throw new Error('Poki SDK no cargó');
        await window.PokiSDK.init().catch(() => {}); // Poki pide arrancar igual si falla
      },
      loadingDone() { window.PokiSDK.gameLoadingFinished(); },
      gameplayStart() { window.PokiSDK.gameplayStart(); },
      gameplayStop() { window.PokiSDK.gameplayStop(); },
      happytime() {},
      showAd(type) {
        const fn = type === 'rewarded' ? window.PokiSDK.rewardedBreak : window.PokiSDK.commercialBreak;
        return fn.call(window.PokiSDK, () => onAdStart())
          .then((success) => (type === 'rewarded' ? !!success : true))
          .catch(() => false);
      },
      async inviteLink(ref) { return await window.PokiSDK.shareableURL({ ref }); },
      inviteParam(key) { return window.PokiSDK.getURLParam(key) || null; },
      async username() { return null; },
      openExternalLink(url) {
        if (window.PokiSDK && window.PokiSDK.openExternalLink) window.PokiSDK.openExternalLink(url);
        else window.open(url, '_blank', 'noopener'); // SDK bloqueado: igual abrir (privacidad, términos)
      },
      platformMuted() { return false; },
      onSettingsChange() {},
    },

    // Web genérica (prueba local o sitio propio): sin anuncios ni SDK.
    web: {
      async init() {},
      loadingDone() {}, gameplayStart() {}, gameplayStop() {}, happytime() {},
      async showAd() { return false; },
      async inviteLink() { return null; },
      inviteParam() { return null; },
      async username() { return null; },
      openExternalLink(url) { window.open(url, '_blank', 'noopener'); },
      platformMuted() { return false; },
      onSettingsChange() {},
    },
  };

  const A = adapters[NAME] || adapters.web;

  // ---------- Estado ----------
  let sdkReady = false;
  let sdkInitDone = false; // el SDK ya terminó de intentar arrancar (bien o mal)
  setTimeout(() => { sdkInitDone = true; }, 15000); // si nunca termina (colgado/bloqueado), a los 15 s cuenta como fallido
  let adInFlight = false;   // pedido de anuncio en curso (aunque todavía no empezó)
  let adPlaying = false;    // anuncio en pantalla
  let adStartedAt = 0;
  let inGameplay = false;
  let lastMidgameAt = 0;
  let inputBlocker = null;

  // ---------- Audio, input y juego durante anuncios ----------
  function setMasterVolume(v) {
    safe(() => { if (typeof _masterGain !== 'undefined' && _masterGain) _masterGain.gain.value = v; });
  }
  // Volumen general: 0 si la plataforma pidió silencio o hay un anuncio; si no, 1 (el juego
  // maneja SFX y música con sus propios buses debajo de este).
  function applyPlatformVolume() {
    setMasterVolume(adPlaying || A.platformMuted() ? 0 : 1);
  }
  // Mientras dura el anuncio el juego sigue corriendo: correr los timers de ataques
  // NPC para que no empiece ni se pierda un ataque que el jugador no puede defender.
  function shiftAttackTimers(ms) {
    if (ms <= 0) return;
    safe(() => { if (typeof nextAttackAt === 'number') nextAttackAt += ms; });
    // El ataque en curso: los NPC quedan pausados mientras hay anuncio (attackBlockedByUI, ver patchGame).
    // Los PvP no se pausan (el reloj del atacante sigue): por eso no se muestran anuncios durante uno.
  }
  // ¿Hay un ataque de otro jugador en curso? (no se pausa durante un anuncio)
  function pvpAttackActive() {
    try { return typeof activeAttack !== 'undefined' && !!activeAttack && !!activeAttack.fromOnline; } catch (e) { return false; }
  }
  function blockInput(on) {
    if (on && !inputBlocker) {
      inputBlocker = document.createElement('div');
      // z 9998: sobre las ventanas del juego, debajo de los overlays de los SDK (Poki pone su anuncio
      // y su botón "tocar para ver" dentro de la página, en z 99999 / 9999).
      inputBlocker.style.cssText = 'position:fixed;inset:0;z-index:9998;background:transparent';
      document.body.appendChild(inputBlocker);
    } else if (!on && inputBlocker) {
      inputBlocker.remove();
      inputBlocker = null;
    }
  }
  // Plazo del anuncio en curso: 90 s para que empiece; una vez que empezó, 5 min (antes el de 90 s
  // corría desde el pedido y cortaba anuncios largos o con la pestaña oculta, perdiendo la recompensa).
  let adWatchdog = null; // { timer, resolve }
  function armAdWatchdog(ms) {
    if (!adWatchdog) return;
    clearTimeout(adWatchdog.timer);
    const w = adWatchdog;
    const fire = () => {
      // Pestaña oculta y el anuncio sin empezar: no puede empezar así; seguir esperando a que vuelva.
      if (document.hidden && !adPlaying) { w.timer = setTimeout(fire, 15000); return; }
      w.resolve(false);
    };
    w.timer = setTimeout(fire, ms);
  }
  let lateAd = null; // anuncio que empezó después de darlo por fallido: { timer }
  let adPending = 0; // pedidos al SDK que todavía no terminaron
  function endLateAd() {
    if (!lateAd) return;
    clearTimeout(lateAd.timer);
    lateAd = null;
    onAdEnd();
    scheduleGameplaySync();
  }
  function onAdStart() {
    if (adPlaying) return;
    if (!adInFlight) { // empezó tarde: protegerlo igual (silencio y pausa), sin premio
      if (adPending <= 0) return; // el SDK ya había terminado ese pedido: "empezó" suelto, ignorarlo
      setGameplay(false);
      adPlaying = true;
      adStartedAt = Date.now();
      applyPlatformVolume();
      lateAd = { timer: setTimeout(endLateAd, 5 * 60 * 1000) };
      return;
    }
    adPlaying = true;
    adStartedAt = Date.now();
    armAdWatchdog(5 * 60 * 1000);
    applyPlatformVolume();
  }
  function onAdEnd() {
    if (!adPlaying) return;
    adPlaying = false;
    shiftAttackTimers(Date.now() - adStartedAt);
    applyPlatformVolume();
  }
  // Un solo anuncio a la vez; al terminar (bien o mal) siempre se limpia el estado.
  async function runAd(type) {
    if (!sdkReady || adInFlight) return false;
    setGameplay(false); // gameplayStop antes del anuncio (con adInFlight=true ya no se enviaría)
    adInFlight = true;
    if (lateAd) endLateAd(); // un tardío que no terminó no le quita el lugar a este
    blockInput(true);
    try {
      // Si el SDK nunca llama de vuelta, se da por fallido (90 s para empezar; ver armAdWatchdog).
      adPending++;
      const adP = Promise.resolve().then(() => A.showAd(type));
      const settled = () => { adPending = Math.max(0, adPending - 1); endLateAd(); };
      adP.then(settled, settled); // si empezó tarde, termina cuando el SDK avisa
      return await Promise.race([
        adP,
        new Promise((res) => { adWatchdog = { resolve: res, timer: null }; armAdWatchdog(90000); }),
      ]);
    } catch (e) {
      console.warn('[platform] anuncio falló', e);
      return false;
    } finally {
      if (adWatchdog) { clearTimeout(adWatchdog.timer); adWatchdog = null; }
      adInFlight = false;
      onAdEnd();
      blockInput(false);
      lastMidgameAt = Date.now(); // ningún intersticial pegado a otro anuncio
      scheduleGameplaySync();
    }
  }

  // ---------- Gameplay start/stop según modales abiertos ----------
  const gameplayLog = [];
  let loadingFinished = false; // gameplayStart solo después de loadingStop / gameLoadingFinished
  function setGameplay(on) {
    if (!sdkReady || adInFlight || adPlaying || on === inGameplay) return;
    if (on && !loadingFinished) return;
    inGameplay = on;
    gameplayLog.push((on ? 'start ' : 'stop ') + new Date().toISOString().slice(11, 19));
    if (gameplayLog.length > 50) gameplayLog.splice(0, gameplayLog.length - 50);
    safe(() => (on ? A.gameplayStart() : A.gameplayStop()));
  }
  // El juego reescribe el HUD en cada frame: no reiniciar la espera en cada cambio
  // (si no, el chequeo nunca llega a correr). Se agenda uno y listo.
  let gpPending = false;
  function scheduleGameplaySync() {
    if (gpPending) return;
    gpPending = true;
    setTimeout(() => {
      gpPending = false;
      const anyModal = document.querySelector('.modal-bg.show, #wrappedBg.show, #forceUpdateModal, #dilemmaBg.show, #enemyEmpireModal.active');
      setGameplay(!anyModal && !document.hidden); // nunca "en juego" con la pestaña oculta
    }, 250);
  }
  // Pestaña oculta: silenciar (suspender el audio) y avisar fin de partida; al volver, reanudar.
  // En Android lo hace el plugin de la app; en la web no había nada (la música seguía sonando).
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      safe(() => { if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state === 'running') audioCtx.suspend(); });
      setGameplay(false);
    } else {
      safe(() => { if (typeof audioCtx !== 'undefined' && audioCtx && audioCtx.state === 'suspended') audioCtx.resume(); });
      scheduleGameplaySync();
    }
  });
  // Teclas que mueven la página (espacio, flechas) y menú contextual / zoom con gestos: los portales
  // piden que el juego no deje desplazar la página del iframe.
  const isTypingTarget = (el) => !!(el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable));
  window.addEventListener('keydown', (e) => {
    if (isTypingTarget(e.target)) return;
    if ([' ', 'Spacebar', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown'].includes(e.key)) e.preventDefault();
  }, { passive: false });
  window.addEventListener('contextmenu', (e) => { if (!isTypingTarget(e.target)) e.preventDefault(); });
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  function watchModals() {
    // Solo cambios de clase de los modales, y modales agregados/quitados directo en <body>.
    new MutationObserver((muts) => {
      for (const m of muts) {
        const t = m.target;
        if (t && t.classList && (t.classList.contains('modal-bg') || t.id === 'wrappedBg' || t.id === 'dilemmaBg' || t.id === 'enemyEmpireModal')) { scheduleGameplaySync(); return; }
      }
    }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
    new MutationObserver(scheduleGameplaySync).observe(document.body, { childList: true });
  }

  // SDK sin iniciar (bloqueador de anuncios): esperar su arranque un poco y, si no, avisarlo claro.
  async function adsUsable() {
    if (adsOffByPortal) { adsOffToast(); return false; }
    if (sdkReady) return true;
    try { await Promise.race([GreedyPlatform.ready, sleep(4000)]); } catch (e) {}
    if (sdkReady) return true;
    if (sdkInitDone) { // no pudo arrancar: bloqueador de anuncios
      safe(() => toast(es()
        ? '📺 Los anuncios están bloqueados. Desactiva el bloqueador de anuncios para usar esto.'
        : '📺 Ads are blocked. Disable your ad blocker to use this.', 'warn'));
    } else { // todavía arrancando
      safe(() => toast(es() ? 'Anuncio no disponible, intenta en un momento' : 'Ad not available, try again in a moment', 'warn'));
    }
    return false;
  }

  // El portal no permite anuncios (CrazyGames "Basic launch"): el juego queda como sin anuncios. Los botones
  // de anuncio muestran "temporalmente deshabilitado" (como en Android) y la tienda premium (que se desbloquea
  // con anuncios) se cierra. Cuando el portal los permita, vuelven solos al recargar.
  let adsOffByPortal = false;
  function adsOffToast() {
    safe(() => toast(es() ? '📺 Anuncios deshabilitados temporalmente' : '📺 Ads temporarily disabled', 'warn'));
  }
  function portalAdsOff() {
    if (adsOffByPortal) return;
    adsOffByPortal = true;
    GreedyPlatform.adsEnabled = false;
    try { ADS_TEMPORARILY_DISABLED = true; } catch (e) {} // watchAd() avisa y no da la recompensa
    const msg = es() ? 'TEMPORALMENTE\nDESHABILITADO' : 'TEMPORARILY\nDISABLED';
    const mark = (b) => { if (b && !b.classList.contains('ad-disabled')) { b.classList.add('ad-disabled'); b.setAttribute('data-disabled-msg', msg); } };
    safe(() => {
      document.querySelectorAll('.boost-btn').forEach((b) => { if (b.querySelector('.ad-tag')) mark(b); });
      mark(document.getElementById('offlineDouble'));
      document.querySelectorAll('button').forEach((b) => { if (b.querySelector('.ad-tag') || /📺/.test(b.textContent || '')) mark(b); });
    });
    safe(() => { document.documentElement.classList.remove('web-ad-store'); document.documentElement.classList.add('web-no-store'); });
    safe(() => { const m = document.getElementById('marketModal'); if (m && m.classList.contains('show')) closeModal('marketModal'); });
  }

  // ---------- Experiencia de portal ----------
  // Idioma: el que dice el portal (si el jugador no eligió uno). Sin dato: el del navegador, como siempre.
  function applyPortalLocale() {
    if (!A.locale) return;
    let saved = null;
    try { saved = window.localStorage.getItem('gceo_lang'); } catch (e) {}
    if (saved) return;
    const loc = A.locale().toLowerCase();
    if (!loc) return;
    const want = loc.indexOf('es') === 0 ? 'es' : 'en';
    if (typeof currentLang !== 'undefined' && currentLang !== want && typeof setLang === 'function') safe(() => setLang(want));
  }

  // Computadora / tablet horizontal: la pantalla de celular angosta se veía chica y con los costados vacíos.
  // Dos columnas: a la izquierda el HUD y la sede con el CEO; a la derecha los negocios. Más grande en
  // pantallas grandes. En celular (vertical) nada cambia.
  let deskZoom = 1;
  function layoutDesk() {
    const W = window.innerWidth, H = window.innerHeight;
    const root = document.documentElement;
    // Celular acostado (pantalla táctil y poca altura): sigue con el diseño de celular, no el de PC.
    const phoneLandscape = H < 500 && window.matchMedia && window.matchMedia('(pointer: coarse)').matches;
    const desk = W >= 760 && W / H >= 1.2 && !phoneLandscape;
    root.classList.toggle('gc-desk', desk);
    deskZoom = desk ? Math.max(1, Math.min(W / 960, H / 540, 1.8)) : 1;
    root.style.setProperty('--gz', String(deskZoom));
    // Zoom solo a la pantalla del juego: las ventanas usan alturas de pantalla (vh) que con zoom se pasaban.
    const app = document.getElementById('app');
    if (app) app.style.zoom = deskZoom !== 1 ? String(deskZoom) : '';
    requestAnimationFrame(fitRoof);
  }
  function fitRoof() {
    const roof = document.querySelector('#towerWrap > .roof');
    if (!roof) return;
    if (!document.documentElement.classList.contains('gc-desk')) { roof.style.removeProperty('--rz'); return; }
    const r = roof.getBoundingClientRect();
    const w = r.width / deskZoom, hh = r.height / deskZoom;
    // La sede es una franja ancha y baja: crece con la altura (lo de los costados se reparte en %).
    const s = Math.max(0.7, Math.min(w / 250, hh / 150, 2.4));
    roof.style.setProperty('--rz', s.toFixed(3));
  }
  // Más estrellas para el cielo alto de la sede en pantalla ancha (en celular quedan en su franja de 80 px).
  function moreStars() {
    const c = document.getElementById('stars');
    if (!c || c.childElementCount >= 60) return;
    for (let i = 0; i < 45; i++) {
      const st = document.createElement('div');
      st.className = 'star';
      st.style.left = (Math.random() * 100).toFixed(1) + '%';
      st.style.top = (Math.random() * 70).toFixed(1) + '%';
      st.style.animationDelay = (Math.random() * 3).toFixed(2) + 's';
      c.appendChild(st);
    }
  }
  window.addEventListener('resize', layoutDesk);
  document.addEventListener('DOMContentLoaded', () => setTimeout(() => safe(moreStars), 800));
  document.addEventListener('DOMContentLoaded', () => { layoutDesk(); setTimeout(layoutDesk, 500); });

  // Inicio limpio: al principio solo lo básico a la vista. Las funciones en línea y extras aparecen cuando
  // el jugador ya tiene 3 negocios (o ya avanzó antes): se veían 12 íconos y un botón rojo de golpe.
  let onlineHidden = false, onlineShownOnce = false;
  function syncEarlyGame() {
    try {
      if (typeof state === 'undefined' || !state || !state.items) return;
      let kinds = 0;
      for (const it of state.items) if (it && it.owned > 0) kinds++;
      const early = kinds < 3 && !(Number(state.resets) > 0) && !(Number(state.ascensions) > 0) && !(Number(state.totalEarned) >= 20000);
      const root = document.documentElement;
      root.classList.toggle('gc-early', early);
      // En la web propia e itch.io lo online (ranking, amigos, corps, espiar) se ve desde el inicio:
      // es lo que distingue al juego. En los portales se muestra al avanzar, como antes.
      const hideOnline = early && NAME !== 'web';
      if (onlineHidden && !hideOnline && onlineShownOnce === false && typeof toast === 'function') {
        toast(es() ? '🌍 ¡Modo online desbloqueado! Ranking, amigos, Mega-Corps y espionaje' : '🌍 Online unlocked! Leaderboard, friends, Mega-Corps and spying', 'success');
      }
      if (!hideOnline) onlineShownOnce = true;
      onlineHidden = hideOnline;
      root.classList.toggle('gc-early-online', hideOnline);
    } catch (e) {}
  }
  setInterval(syncEarlyGame, 1000);

  // ---------- API pública ----------
  const GreedyPlatform = {
    name: NAME,
    adsEnabled: NAME === 'crazygames' || NAME === 'poki',
    purchasesEnabled: STRIPE_ON, // web propia/itch: Stripe. Poki no permite; CrazyGames solo con Xsolla (pendiente)
    cachedUsername: null,
    ready: null,

    // Muestra un anuncio con recompensa. Devuelve true si se completó.
    async showRewardedAsync() {
      if (adInFlight) return false; // ya hay uno cargando: sin aviso de error
      if (!(await adsUsable())) return false;
      if (adInFlight) return false; // otro toque lo pidió mientras se esperaba el SDK
      if (pvpAttackActive()) {
        safe(() => toast(es() ? '⚔️ Primero defiéndete del ataque' : '⚔️ Defend against the attack first', 'warn'));
        return false;
      }
      const ok = await runAd('rewarded');
      if (!ok) {
        safe(() => toast(es()
          ? 'Anuncio no disponible, intenta en un momento'
          : 'Ad not available, try again in a moment', 'warn'));
      }
      return ok;
    },

    async showRewarded(onReward) {
      if (await this.showRewardedAsync()) safe(onReward);
    },

    // Anuncio intersticial en una pausa natural (después de un prestige).
    async showMidgame() {
      if (!this.adsEnabled || adsOffByPortal || adInFlight) return;
      if (pvpAttackActive()) return; // no tapar un ataque PvP en curso
      if (Date.now() - lastMidgameAt < MIDGAME_MIN_INTERVAL_MS) return;
      lastMidgameAt = Date.now();
      await runAd('midgame');
    },

    happytime() { if (sdkReady && !adInFlight && !adPlaying) safe(() => A.happytime()); },

    async getInviteLink(ref) {
      if (!sdkReady) return null;
      try { return await A.inviteLink(ref); } catch (e) { return null; }
    },
    getInviteParam(key) {
      if (!sdkReady) return null;
      try { return A.inviteParam(key); } catch (e) { return null; }
    },
    openExternalLink(url) { safe(() => A.openExternalLink(url)); },

    // Llamado por build.mjs justo antes de init() del juego.
    patchGame() {
      try { bootSave = window.localStorage.getItem(saveKey()); } catch (e) {} // lo que va a leer init()
      bootRead = true;
      patchGame();
    },

    // Diagnóstico (consola): estado de la integración con la plataforma.
    _debug() {
      return { platform: NAME, sdkReady, inGameplay, adInFlight, adPlaying, storageIsMemory, gameplayEvents: gameplayLog.slice(-20) };
    },
  };
  window.GreedyPlatform = GreedyPlatform;

  // Anuncios con recompensa: el juego llama window.GreedyAds.showRewarded(cb) desde watchAd().
  if (GreedyPlatform.adsEnabled) {
    window.GreedyAds = { showRewarded: (cb) => GreedyPlatform.showRewarded(cb) };
  }

  // ---------- Init del SDK ----------
  GreedyPlatform.ready = (async () => {
    try {
      // Los SDK agregan elementos al <body>: esperar a que exista.
      if (document.readyState === 'loading') {
        await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
      }
      await A.init();
      sdkReady = true;
      if (A.adsAllowed && !A.adsAllowed()) portalAdsOff();
      try {
        const name = await A.username();
        if (name) GreedyPlatform.cachedUsername = name;
      } catch (e) {}
    } catch (e) {
      console.warn('[platform] SDK init falló, el juego sigue sin anuncios:', e);
    }
    sdkInitDone = true;
  })();

  // ---------- Misma partida en todas las plataformas ----------
  // Todas las versiones (Android, CrazyGames, Poki, web) usan el mismo Firebase.
  // Una partida = un playerId + cloudSaves/{playerId}; owners/{playerId} dice qué
  // dispositivos son dueños (ver "SEGURIDAD" en www/index.html).
  //  - Backup Code "playerId.clave": copiar en un dispositivo y pegar en otro.
  //  - CrazyGames con sesión iniciada: playerId + clave quedan guardados en la cuenta.
  const PID_KEY = 'gceo_player_id';
  const secretKeyFor = (pid) => 'gceo_owner_secret_' + pid; // clave local por partida (igual que el juego)
  // Claves en los datos de la cuenta de la plataforma (separadas de las del juego).
  const ACC_PID = 'greedy_account_player_id';
  const ACC_SECRET = 'greedy_account_secret';
  const FORCE_KEY = 'gceo_web_force_cloud_load';
  const GUEST_BACKUP_KEY = 'gceo_guest_backup';
  const RELOAD_GUARD = 'greedy-account-switch'; // en window.name: sobrevive al reload de la pestaña
  const PID_ACCOUNT_KEY = 'gceo_pid_account'; // de qué cuenta de la plataforma es la partida local
  const ASK_CLOUD_KEY = 'gceo_web_ask_cloud'; // partida apartada restaurada: el arranque pregunta siempre
  const userKey = (u) => (u && (u.id || u.userId || u.username)) ? String(u.id || u.userId || u.username) : null;
  const ls = {
    get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} },
    del: (k) => { try { localStorage.removeItem(k); } catch (e) {} },
  };
  const isForcedLoadPending = () => ls.get(FORCE_KEY) === '1';
  const saveKey = () => (typeof SAVE_KEY !== 'undefined' ? SAVE_KEY : 'gceo_save_v1');
  const ownerSecret = () => (window.greedyOwnership ? window.greedyOwnership.secret() : null);

  // Vincular la cuenta a una partida (primera vez, o el jugador restauró un Backup Code).
  async function linkAccountTo(id) {
    if (!A.account || !id || !sdkReady) return;
    try {
      if (!(await A.account.user())) return;
      await A.account.set(ACC_PID, id);
      const secret = ownerSecret();
      if (secret) await A.account.set(ACC_SECRET, secret);
    } catch (e) {}
  }
  // Solo completar la clave si la cuenta YA apunta a esta partida (nunca cambia la partida de la cuenta).
  async function addAccountSecretIfMissing(id) {
    if (!A.account || !id || !sdkReady) return;
    try {
      if (!(await A.account.user())) return;
      if ((await A.account.get(ACC_PID)) !== id) return;
      const secret = ownerSecret();
      if (secret && (await A.account.get(ACC_SECRET)) !== secret) await A.account.set(ACC_SECRET, secret);
    } catch (e) {}
  }

  // BORRAR PARTIDA: la cuenta deja de apuntar a la partida borrada (si no, al recargar se volvía a cargar).
  // Con pid: solo si la cuenta todavía apunta a esa partida (otro dispositivo pudo vincular otra mientras tanto).
  window.greedyPlatformOnHardReset = async (pid) => {
    try {
      if (!A.account || !sdkReady || !(await A.account.user())) return;
      if (pid && (await A.account.get(ACC_PID)) !== pid) return;
      await A.account.set(ACC_PID, '');
      await A.account.set(ACC_SECRET, '');
      ls.del(PID_ACCOUNT_KEY);
    } catch (e) {}
  };

  // Si Firebase niega la partida a este dispositivo, el juego prueba la clave guardada en la
  // cuenta de la plataforma (si la cuenta apunta a esa partida) antes de preguntarle al jugador.
  window.greedyOwnershipRecoverers = window.greedyOwnershipRecoverers || [];
  window.greedyOwnershipRecoverers.push(async (pid) => {
    if (!A.account) return null;
    await GreedyPlatform.ready;
    if (!sdkReady || !(await A.account.user())) return null;
    if ((await A.account.get(ACC_PID)) !== pid) return null;
    return (await A.account.get(ACC_SECRET)) || null;
  });

  function guestHasRealProgress(raw) {
    try {
      const s = JSON.parse(raw || 'null');
      if (!s) return false;
      return (s.resets || 0) > 0 || (s.totalEarnedAllTime || 0) + (s.totalEarned || 0) > 100000;
    } catch (e) { return false; }
  }

  // Apartar la partida local de OTRA cuenta (navegador compartido). Antes se sube a SU nube (si no, al volver
  // esa cuenta cargaba una copia vieja y perdía lo jugado): solo si la decisión de la nube del arranque ya se
  // tomó (si no, cloudSave podría abrir esa pregunta), y máximo 8 s. Queda además una copia local.
  async function parkOtherAccountSave(owner, localId) {
    // Carga forzada pendiente: lo que hay en memoria es una partida vacía de espera, no la de esa cuenta.
    if (isForcedLoadPending()) { ls.del(FORCE_KEY); return; }
    // Sin save(): le pondría lastSeen = ahora y esa cuenta perdería sus ganancias offline.
    const synced = await uploadIfCloudNotNewer(localId);
    try {
      ls.set('gceo_parked_' + owner, JSON.stringify({
        playerId: localId, nick: ls.get('gceo_player_nick'), save: ls.get(saveKey()),
        h: ls.get(saveKey() + '_h'), hv: ls.get(saveKey() + '_hv'), at: Date.now(), synced,
      }));
    } catch (e) {}
  }
  // Subirla a su nube solo con la decisión de la nube del arranque tomada (si no, cloudSave podría abrir
  // esa pregunta) y si nadie subió algo más nuevo desde otro dispositivo. true = la nube quedó al día.
  async function uploadIfCloudNotNewer(localId) {
    try {
      if (typeof _cloudSyncDone === 'undefined' || !_cloudSyncDone || typeof cloudSave !== 'function') return false;
      if (typeof _cloudSyncDeclined !== 'undefined' && _cloudSyncDeclined) return false;
      if (!window.firebaseFns || !window.firebaseDB) return false;
      const { doc, getDoc } = window.firebaseFns;
      const snap = await Promise.race([getDoc(doc(window.firebaseDB, 'cloudSaves', localId)), sleep(5000).then(() => null)]);
      if (!snap) return false;
      const baseline = Math.max(Number(window._localSaveTs) || 0, (typeof lastCloudSaveAt === 'number') ? lastCloudSaveAt : 0);
      if (snap.exists() && (Number(snap.data().savedAt) || 0) > baseline + 60000) return false; // otro dispositivo subió después
      return (await Promise.race([cloudSave(true), sleep(8000).then(() => false)])) === true;
    } catch (e) { return false; }
  }
  // La cuenta que vuelve a entrar recupera su partida apartada en este navegador (puede tener progreso que
  // nunca llegó a su nube). La pregunta de la nube del arranque compara con la de la nube.
  function restoreParkedSave(uKey, accountId) {
    try {
      const p = JSON.parse(ls.get('gceo_parked_' + uKey) || 'null');
      if (!p) return false;
      // Copia de otra partida (la cuenta ahora apunta a otra) o ya subida al apartarla: la nube manda.
      if (p.playerId !== accountId || !p.save || p.synced === true) { ls.del('gceo_parked_' + uKey); return false; }
      ls.set(saveKey(), p.save);
      if (ls.get(saveKey()) !== p.save) { ls.del(saveKey()); return false; } // no entró (almacenamiento lleno)
      // No se sabe si es más nueva o más vieja que la de la nube: que el arranque pregunte siempre
      // (la marca la pone la página nueva, ver checkCloudSyncOnLoad más abajo).
      ls.set(ASK_CLOUD_KEY, accountId);
      if (p.h) ls.set(saveKey() + '_h', p.h); else ls.del(saveKey() + '_h');
      if (p.hv) ls.set(saveKey() + '_hv', p.hv); else ls.del(saveKey() + '_hv');
      if (p.nick) ls.set('gceo_player_nick', p.nick);
      ls.del('gceo_parked_' + uKey);
      return true;
    } catch (e) { return false; }
  }

  // Si la cuenta de la plataforma ya tiene una partida distinta a la local, cambiar a ella.
  let accountSyncRunning = false;
  async function syncPlatformAccount() {
    if (!A.account || storageIsMemory || accountSyncRunning) return;
    accountSyncRunning = true;
    try {
      const user = await A.account.user();
      if (!user) return; // invitado: nada que vincular
      const uKey = userKey(user);
      const localId = ls.get(PID_KEY);
      const accountId = await A.account.get(ACC_PID);
      // Navegador compartido: ¿la partida local es de OTRA cuenta de la plataforma?
      const localOwner = ls.get(PID_ACCOUNT_KEY);
      const localIsOther = !!(localOwner && uKey && localOwner !== uKey && localId && localId !== accountId);
      if (!accountId) {
        if (localIsOther) {
          // La partida local es de OTRA cuenta. Antes esta cuenta la seguía jugando y guardando en la nube de
          // la otra. Se aparta (subida a su nube y con copia local) y esta cuenta empieza una partida propia.
          if (window.name === RELOAD_GUARD) { console.warn('[platform] ya se recargó para separar cuentas'); return; }
          await parkOtherAccountSave(localOwner, localId);
          [PID_KEY, saveKey(), saveKey() + '_h', saveKey() + '_hv', 'gceo_player_nick'].forEach(ls.del);
          ls.set(PID_ACCOUNT_KEY, uKey);
          window.name = RELOAD_GUARD;
          // Que pagehide / visibilitychange no vuelvan a guardar la partida en memoria al recargar.
          safe(() => { window.save = function () {}; });
          location.reload();
          return;
        }
        await linkAccountTo(localId);
        if (uKey) ls.set(PID_ACCOUNT_KEY, uKey);
        if (window.name === RELOAD_GUARD) window.name = '';
        return;
      }
      if (accountId === localId) {
        if (uKey) ls.set(PID_ACCOUNT_KEY, uKey);
        if (window.name === RELOAD_GUARD) window.name = '';
        await addAccountSecretIfMissing(localId);
        return;
      }
      if (window.name === RELOAD_GUARD) {
        console.warn('[platform] ya se recargó para cambiar de cuenta y no quedó guardado; no se reintenta');
        return;
      }
      const accountSecret = await A.account.get(ACC_SECRET);
      // Antes de tocar nada: confirmar que este dispositivo puede entrar a la partida de la cuenta.
      if (window.greedyOwnership && !(await window.greedyOwnership.join(accountId, accountSecret || null, { allowUnclaimed: true }))) {
        console.warn('[platform] no se pudo entrar a la partida de la cuenta (sin conexión o sin clave); se sigue con la local');
        return;
      }
      const guest = ls.get(saveKey());
      if (localIsOther) {
        // Lo local es de otra cuenta (no de invitado): apartarlo para esa cuenta, sin preguntar.
        await parkOtherAccountSave(localOwner, localId);
      } else if (guestHasRealProgress(guest)) {
        const STAY_KEY = 'gceo_web_stay_' + accountId;
        if (Date.now() - (Number(ls.get(STAY_KEY)) || 0) < 7 * 86400000) return; // eligió seguir aquí hace poco
        const ok = await customConfirm(es()
          ? 'Tu cuenta tiene otra partida guardada.\n\n¿Cargarla? Reemplaza el progreso de invitado de este navegador.'
          : 'Your account has another saved game.\n\nLoad it? It replaces the guest progress in this browser.', {
          title: '☁️ ' + (es() ? 'PARTIDA DE TU CUENTA' : 'YOUR ACCOUNT SAVE'),
          okText: es() ? 'CARGAR' : 'LOAD',
          cancelText: es() ? 'SEGUIR AQUÍ' : 'STAY HERE',
        });
        if (!ok) { ls.set(STAY_KEY, String(Date.now())); return; }
      }
      if (guest && localId && !localIsOther) {
        ls.set(GUEST_BACKUP_KEY, JSON.stringify({
          playerId: localId, nick: ls.get('gceo_player_nick'),
          save: guest, h: ls.get(saveKey() + '_h'), hv: ls.get(saveKey() + '_hv'), at: Date.now(),
        }));
      }
      ls.set(PID_KEY, accountId);
      if (uKey) ls.set(PID_ACCOUNT_KEY, uKey);
      if (accountSecret) ls.set(secretKeyFor(accountId), accountSecret);
      [saveKey(), saveKey() + '_h', saveKey() + '_hv', 'gceo_player_nick'].forEach(ls.del);
      // Su partida apartada en este navegador (si otra cuenta entró después) en vez de la copia de la nube,
      // que puede ser más vieja; la pregunta de la nube del arranque compara. Si no hay, bajar la de la nube.
      if (!restoreParkedSave(uKey, accountId)) ls.set(FORCE_KEY, '1');
      window.name = RELOAD_GUARD;
      safe(() => { window.save = function () {}; }); // ver arriba: no re-guardar al recargar
      location.reload();
    } catch (e) {
      console.warn('[platform] sync de cuenta falló', e);
    } finally {
      accountSyncRunning = false;
    }
  }

  // Volver a la partida de invitado (si la de la cuenta resultó inaccesible).
  function restoreGuestBackup() {
    try {
      const b = JSON.parse(ls.get(GUEST_BACKUP_KEY) || 'null');
      if (!b || !b.playerId) return false;
      ls.set(PID_KEY, b.playerId);
      if (b.nick) ls.set('gceo_player_nick', b.nick);
      if (b.save) ls.set(saveKey(), b.save);
      if (b.h) ls.set(saveKey() + '_h', b.h);
      if (b.hv) ls.set(saveKey() + '_hv', b.hv);
      return true;
    } catch (e) { return false; }
  }

  // Después del cambio de cuenta: bajar la partida de la nube sin preguntar.
  // Un error (red, permisos) NO borra la marca: se reintenta, y mientras tanto no se
  // sube nada a la nube ni al ranking (para no pisar la partida de la cuenta con una vacía).
  let forcedLoadRunning = null;
  function runForcedCloudLoad() {
    if (!isForcedLoadPending()) return Promise.resolve(false);
    if (forcedLoadRunning) return forcedLoadRunning;
    forcedLoadRunning = (async () => {
      for (let attempt = 0; isForcedLoadPending(); attempt++) {
        if (window.firebaseReady && window.firebaseFns && window.firebaseDB) {
          try {
            if (window.greedyOwnership) await window.greedyOwnership.ensure();
            const { doc, getDoc } = window.firebaseFns;
            const snap = await Promise.race([
              getDoc(doc(window.firebaseDB, 'cloudSaves', ls.get(PID_KEY))),
              sleep(15000).then(() => { throw Object.assign(new Error('timeout'), { code: 'net-timeout' }); }),
            ]);
            ls.del(FORCE_KEY);
            if (window.name === RELOAD_GUARD) window.name = '';
            const cd = snap.exists() ? snap.data() : null;
            if (cd && cd.deleted === true) { // la partida de la cuenta fue borrada en otro dispositivo
              const deletedPid = ls.get(PID_KEY);
              try { if (window.greedyPlatformOnHardReset) await Promise.race([window.greedyPlatformOnHardReset(deletedPid), sleep(8000)]); } catch (e2) {}
              if (restoreGuestBackup()) { reloadWithoutSaving(); return false; } // vuelve la de invitado
            }
            if (cd && cd.state && cd.deleted !== true) {
              applyCloudState(cd);
              safe(() => render());
              safe(() => toast(es() ? '☁️ Partida de tu cuenta cargada' : '☁️ Your account save was loaded', 'success'));
              return true;
            }
            // Sin partida usable: igual dejar prendida la protección de la nube (fecha conocida).
            safe(() => { window._cloudKnownSavedAt = cd ? (Number(cd.savedAt) || 0) : 0; window._cloudCleanAt = Date.now(); });
            return false; // la cuenta no tenía partida en la nube: se empieza de cero
          } catch (e) {
            console.warn('[platform] carga de la partida de la cuenta falló, se reintenta', e && (e.code || e.message));
          }
        }
        await sleep(Math.min(30000, 3000 * (attempt + 1)));
      }
      return false;
    })().finally(() => { forcedLoadRunning = null; });
    return forcedLoadRunning;
  }

  // Si Firebase niega la partida de la cuenta, volver a la de invitado en vez de inventar un ID nuevo.
  // (Este listener se registra antes que el del juego, así que puede frenarlo.)
  window.addEventListener('greedy-ownership-denied', (ev) => {
    if (!isForcedLoadPending()) return;
    ev.stopImmediatePropagation();
    ls.del(FORCE_KEY);
    if (restoreGuestBackup()) reloadWithoutSaving();
  });

  // Recargar sin que pagehide / visibilitychange guarden (ni suban) la partida en memoria encima de la que se
  // acaba de dejar en este navegador.
  function reloadWithoutSaving() {
    safe(() => { window.save = function () {}; });
    safe(() => { window.cloudSave = async function () { return false; }; });
    location.reload();
  }

  // Restaurar con Backup Code usando un cuadro propio (window.prompt puede estar
  // bloqueado dentro del iframe de las plataformas).
  function openCodeModal() {
    let bg = document.getElementById('webCodeModal');
    if (!bg) {
      bg = document.createElement('div');
      bg.className = 'modal-bg';
      bg.id = 'webCodeModal';
      bg.innerHTML = `
        <div class="modal" style="max-width:380px">
          <button class="modal-close" id="webCodeClose">×</button>
          <div class="modal-title" id="webCodeTitle"></div>
          <div class="modal-section" id="webCodeText" style="text-align:center;font-size:13px;line-height:1.5"></div>
          <input id="webCodeInput" type="text" autocomplete="off" spellcheck="false"
            style="width:100%;padding:10px;margin:8px 0;font-family:inherit;font-size:16px;background:var(--bg);color:var(--gold-br);border:2px solid var(--green-dk);user-select:text;-webkit-user-select:text">
          <button class="modal-btn gold" id="webCodeOk" style="margin:0"></button>
        </div>`;
      document.body.appendChild(bg);
      bg.querySelector('#webCodeClose').onclick = () => bg.classList.remove('show');
      bg.querySelector('#webCodeOk').onclick = () => {
        const code = bg.querySelector('#webCodeInput').value;
        bg.classList.remove('show');
        restoreFromCode(code);
      };
    }
    bg.querySelector('#webCodeTitle').textContent = es() ? '🔑 CÓDIGO DE RESPALDO' : '🔑 BACKUP CODE';
    bg.querySelector('#webCodeText').textContent = es()
      ? 'Pega el Backup Code de tu otra partida:'
      : 'Paste the Backup Code from your other save:';
    bg.querySelector('#webCodeOk').textContent = es() ? '📥 RESTAURAR' : '📥 RESTORE';
    bg.querySelector('#webCodeInput').value = '';
    bg.classList.add('show');
    setTimeout(() => bg.querySelector('#webCodeInput').focus(), 50);
  }

  // La lógica (validar, registrarse como dueño con la clave, bajar la nube) es la del juego.
  async function restoreFromCode(code) {
    if (!String(code || '').trim()) return;
    if (typeof restoreSaveFromBackupCode !== 'function') return;
    if (await restoreSaveFromBackupCode(code)) {
      const box = document.getElementById('backupCodeBox');
      if (box && typeof currentBackupCode === 'function') box.textContent = currentBackupCode() || '—';
      linkAccountTo(playerId); // el jugador eligió esta partida: la cuenta pasa a apuntar a ella
    }
  }

  // Cuando Firebase confirma al dueño ya existe la clave: completarla en la cuenta (sin cambiar la partida).
  window.addEventListener('greedy-owner-ready', () => {
    if (typeof playerId !== 'undefined' && !accountSyncRunning && !isForcedLoadPending()) {
      addAccountSecretIfMissing(playerId);
    }
  });

  // El juego asigna el botón de restaurar (con window.prompt) dentro de init(); se reemplaza
  // apenas termina el HTML, antes de que el jugador pueda tocarlo.
  document.addEventListener('DOMContentLoaded', () => {
    const pasteBtn = document.getElementById('pasteBackupCodeBtn');
    if (pasteBtn) pasteBtn.onclick = openCodeModal;
  });

  // Cuando el juego terminó de cargar: sync de cuenta, loadingStop + gameplayStart.
  window.addEventListener('load', async () => {
    runForcedCloudLoad();
    await GreedyPlatform.ready;
    if (!sdkReady) return;
    syncPlatformAccount();
    if (A.account) A.account.onLogin(() => syncPlatformAccount());
    safe(() => A.loadingDone());
    loadingFinished = true;
    applyPlatformVolume();
    A.onSettingsChange(applyPlatformVolume);
    applyPortalLocale();
    watchModals();
    scheduleGameplaySync();
  });

  // ---------- Parches sobre funciones globales del juego ----------
  function wrapGlobal(name, makeWrapper) {
    const orig = window[name];
    if (typeof orig !== 'function') {
      console.warn('[platform] no existe la función global', name);
      return;
    }
    window[name] = makeWrapper(orig);
  }

  function toastNoStore() {
    safe(() => toast(es()
      ? '🛍️ La tienda premium no está disponible en esta versión'
      : '🛍️ The premium store is not available in this version', 'warn'));
  }

  // ¿Responde Firestore? Lee config/app con límite de 6 s. Un "sí" se recuerda 5 minutos.
  let reachableUntil = 0;
  async function serverReachable() {
    if (Date.now() < reachableUntil) return true;
    if (!window.firebaseReady || !window.firebaseDB || !window.firebaseFns) return false;
    try {
      const { doc, getDoc } = window.firebaseFns;
      await Promise.race([
        getDoc(doc(window.firebaseDB, 'config', 'app')),
        sleep(6000).then(() => { throw new Error('timeout'); }),
      ]);
      reachableUntil = Date.now() + 5 * 60 * 1000;
      return true;
    } catch (e) {
      return false;
    }
  }

  function sanitizeNick(name) {
    const clean = String(name || '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 12); // el juego acepta hasta 12
    return clean.length >= 3 ? clean : null;
  }

  // ---------- Tienda premium en web: cosméticos con anuncios, sin dinero real ----------
  // Poki prohíbe IAP y CrazyGames solo permite Xsolla, así que en web los cosméticos
  // (marcos, skins, frases, emojis) se desbloquean viendo anuncios con recompensa.
  // CEO Pass y Starter Pack dan ventajas de juego: no están disponibles en web.
  const AD_UNLOCK_TABS = ['frames', 'skins', 'phrases', 'emojis'];
  const adsForPrice = (price) => Math.min(20, Math.max(2, Math.ceil(price / 0.5)));

  function catalogPrice(productId) {
    const find = (list, pred) => (Array.isArray(list) ? list.find(pred) : null);
    if (productId.startsWith('skin_')) {
      const s = find(typeof PREMIUM_SKINS_CATALOG !== 'undefined' && PREMIUM_SKINS_CATALOG, (x) => 'skin_' + x.id === productId);
      return s ? s.price : null;
    }
    if (productId.startsWith('frame_')) {
      const f = find(typeof FRAMES_CATALOG !== 'undefined' && FRAMES_CATALOG, (x) => 'frame_' + x.id === productId);
      return f ? f.price : null;
    }
    for (const list of [
      typeof FRAME_PACKS_CATALOG !== 'undefined' ? FRAME_PACKS_CATALOG : null,
      typeof PHRASE_PACKS_CATALOG !== 'undefined' ? PHRASE_PACKS_CATALOG : null,
      typeof EMOJI_PACKS_CATALOG !== 'undefined' ? EMOJI_PACKS_CATALOG : null,
    ]) {
      const p = find(list, (x) => x.id === productId);
      if (p) return p.price;
    }
    return null; // ceo_pass, starter_pack u otro: no se desbloquea con anuncios
  }

  function adProgress(productId) {
    const map = (state.webAdUnlocks && typeof state.webAdUnlocks === 'object') ? state.webAdUnlocks : {};
    return map[productId] || 0;
  }

  // Reemplaza los precios en $ del market por la cantidad de anuncios.
  function relabelMarket() {
    const c = document.getElementById('marketContent');
    if (!c) return;
    const label = (productId, withName) => {
      const price = catalogPrice(productId);
      if (price === null) return null;
      const need = adsForPrice(price);
      const done = adProgress(productId);
      const verb = es() ? 'DESBLOQUEAR' : 'UNLOCK';
      return withName ? `📺 ${verb} ${done}/${need}` : `📺 ${done}/${need}`;
    };
    c.querySelectorAll('button[data-pack]').forEach((b) => { const l = label(b.dataset.pack, true); if (l) b.textContent = l; });
    c.querySelectorAll('button[data-ppid]').forEach((b) => { const l = label(b.dataset.ppid, true); if (l) b.textContent = l; });
    c.querySelectorAll('button[data-epid]').forEach((b) => { const l = label(b.dataset.epid, true); if (l) b.textContent = l; });
    c.querySelectorAll('button[data-sid]').forEach((b) => { const l = label('skin_' + b.dataset.sid, false); if (l) b.textContent = l; });
    // Precios sueltos (encabezado de rareza de skins): "$1.99" -> "📺×4"
    const walker = document.createTreeWalker(c, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach((n) => {
      if (/\$\d+\.\d\d/.test(n.nodeValue)) {
        n.nodeValue = n.nodeValue.replace(/\$(\d+\.\d\d)/g, (m, p) => '📺×' + adsForPrice(parseFloat(p)));
      }
    });
  }

  async function unlockWithAds(name, productId) {
    const price = catalogPrice(productId || '');
    if (price === null) { toastNoStore(); return false; }
    const need = adsForPrice(price);
    const done = adProgress(productId);
    if (!(await adsUsable())) return false; // bloqueados: no ofrecer "ver un anuncio"
    const ok = await customConfirm(es()
      ? `Desbloquea ${name} viendo ${need} anuncios.\n\nProgreso: ${done}/${need}\n\n¿Ver un anuncio ahora?`
      : `Unlock ${name} by watching ${need} ads.\n\nProgress: ${done}/${need}\n\nWatch an ad now?`, {
      title: '📺 ' + (es() ? 'DESBLOQUEAR' : 'UNLOCK'),
      okText: es() ? 'VER ANUNCIO' : 'WATCH AD',
      cancelText: es() ? 'CANCELAR' : 'CANCEL',
    });
    if (!ok) return false;
    const watched = await GreedyPlatform.showRewardedAsync();
    if (!watched) return false;
    if (!state.webAdUnlocks || typeof state.webAdUnlocks !== 'object') state.webAdUnlocks = {};
    const now = (state.webAdUnlocks[productId] || 0) + 1;
    if (now >= need) {
      delete state.webAdUnlocks[productId];
      return true; // el juego entrega el item como si fuera una compra
    }
    state.webAdUnlocks[productId] = now;
    safe(() => save());
    safe(() => toast(`📺 ${name}: ${now}/${need}`, 'success'));
    safe(() => renderMarket());
    return false;
  }

  function patchGame() {
    const firstSession = !bootSave && !storageIsMemory; // partida nueva en este navegador
    // P1) Edad: CrazyGames es para 13+ (PEGI 12) y no hace falta preguntarla (era lo primero que veía un
    //     jugador nuevo). Poki tiene público infantil: sin pregunta, pero el chat con desconocidos queda
    //     limitado siempre (sin marcar la partida como de menor: eso viajaba a Android con la partida).
    if (NAME === 'crazygames') {
      wrapGlobal('needsAgeGate', () => function () {
        if (typeof state !== 'undefined' && state && !state.ageGateDone) state.ageGateDone = true;
        return false;
      });
    } else if (NAME === 'poki') {
      wrapGlobal('needsAgeGate', () => function () { return false; });
      // Invitaciones: en Poki lo social está apagado; sin esto esperaba la edad para siempre (cada 5 s).
      wrapGlobal('checkReferralFromURL', () => async function () {});
    }
    // P2) Chat: en Poki siempre limitado; en CrazyGames, si el jugador lo apagó en el portal.
    wrapGlobal('isSocialBlockedByAge', (orig) => function () {
      if (NAME === 'poki') return true;
      if (A.chatDisabled && sdkReady && A.chatDisabled()) return true;
      return orig.apply(this, arguments);
    });
    // P3) Primera partida: directo a jugar (el bono diario se abría encima antes del primer toque). El ícono
    //     del regalo queda marcado; desde la próxima visita se abre solo como siempre.
    if (firstSession) {
      wrapGlobal('maybeAutoOpenDailyBonus', () => function () {});
    }
    // P4) Ajustar la sede al tamaño de la columna cuando cambia el tema (applySkyDecorations corre solo entonces).
    wrapGlobal('applySkyDecorations', (orig) => function () {
      const r = orig.apply(this, arguments);
      requestAnimationFrame(fitRoof);
      return r;
    });
    syncEarlyGame();
    // 0) Durante un anuncio el juego queda en pausa: ni ataques (el NPC en curso se pausa), ni dilemas,
    //    ni eventos, ni objetos que aparecen (antes un ataque podía perderse con el anuncio en pantalla).
    //    Un ataque PvP que llega durante el anuncio se procesa al terminar (su reloj no se detiene).
    wrapGlobal('processIncomingAttacks', (orig) => async function () {
      if (adBusy()) { setTimeout(() => safe(() => processIncomingAttacks()), 3000); return; }
      return orig.apply(this, arguments);
    });
    const adBusy = () => adInFlight || adPlaying;
    wrapGlobal('attackBlockedByUI', (orig) => function () { return adBusy() || orig.apply(this, arguments); });
    wrapGlobal('maybeStartDilemma', (orig) => function () { if (adBusy()) return; return orig.apply(this, arguments); });
    wrapGlobal('maybeSpawn', (orig) => function () { if (adBusy()) return; return orig.apply(this, arguments); });
    wrapGlobal('triggerEvent', (orig) => function () {
      if (adBusy()) { safe(() => { state.nextEventAt = Date.now() + 30000; }); return; }
      return orig.apply(this, arguments);
    });
    // 1) Sin compras con dinero real. Nunca regalar la compra (antes salía un confirm "[DEMO]").
    //    Con anuncios: los cosméticos se desbloquean viendo anuncios. Sin anuncios (web): tienda oculta.
    if (STRIPE_ON) {
      document.documentElement.classList.add('web-stripe');
      // Precio de la web = precio completo (el -50% de la primera compra es de Google Play).
      wrapGlobal('hasFirstTimeBonus', () => function () { return false; });
      wrapGlobal('markFirstPurchase', () => function () {});
      wrapGlobal('priceLabel', () => function (productId, usd) {
        const price = catalogPrice(String(productId || ''));
        return '$' + Number(price !== null ? price : (usd || 0)).toFixed(2);
      });
      let checkoutPendingUntil = 0;
      wrapGlobal('mockPurchaseConfirm', () => async function (name, price, productId) {
        productId = String(productId || '');
        if (typeof isSocialBlockedByAge === 'function' && isSocialBlockedByAge()) {
          safe(() => toast(es() ? 'Las compras no están disponibles en tu cuenta' : 'Purchases are not available on your account', 'warn'));
          return false;
        }
        const user = window.firebaseAuth && window.firebaseAuth.currentUser;
        const pid = (typeof playerId !== 'undefined' && playerId) ? playerId : null;
        if (!user || !pid) {
          safe(() => toast(es() ? '📡 Sin conexión con el servidor, intenta en un momento' : '📡 No connection to the server, try again in a moment', 'warn'));
          return false;
        }
        safe(() => toast(es() ? '🔒 Preparando el pago seguro…' : '🔒 Preparing secure checkout…'));
        let data = null, status = 0;
        try {
          if (window.greedyOwnership && window.greedyOwnership.ensure) await window.greedyOwnership.ensure();
          const token = await user.getIdToken();
          const r = await fetch(STRIPE_CHECKOUT_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ productId, playerId: pid, lang: es() ? 'es' : 'en' }),
          });
          status = r.status;
          data = await r.json().catch(() => null);
        } catch (e) { status = 0; }
        if (status === 409) {
          safe(() => toast(es() ? '✅ Ya lo tienes: sincronizando tus compras…' : '✅ You already own it: syncing your purchases…', 'success'));
          syncWebPurchases();
          return false;
        }
        if (!data || !data.url) {
          safe(() => toast(es() ? '❌ No se pudo abrir el pago, intenta de nuevo' : "❌ Couldn't open checkout, please try again", 'danger'));
          return false;
        }
        const label = '$' + Number(catalogPrice(productId) || price || 0).toFixed(2) + (productId === 'ceo_pass' ? (es() ? '/mes' : '/month') : '');
        const ok = await customConfirm(es()
          ? name + ' — ' + label + ' + impuestos\n\nSe abre el pago seguro de Stripe en una pestaña nueva. Al terminar, vuelve aquí: el artículo aparece solo.'
          : name + ' — ' + label + ' + tax\n\nStripe secure checkout opens in a new tab. When you finish, come back here: the item appears automatically.', {
          title: '💳 ' + (es() ? 'PAGO SEGURO' : 'SECURE CHECKOUT'),
          okText: es() ? 'PAGAR' : 'PAY',
          cancelText: es() ? 'CANCELAR' : 'CANCEL',
        });
        if (!ok) return false;
        const w = window.open(data.url, '_blank', 'noopener');
        if (!w) { try { window.location.href = data.url; } catch (e) {} }
        checkoutPendingUntil = Date.now() + 20 * 60 * 1000;
        return false; // el artículo lo entrega syncWebPurchases cuando Stripe confirma el pago
      });
      // Compras confirmadas por el servidor (purchases/{playerId}/items) → entregar las que falten aquí.
      let syncing = false;
      async function syncWebPurchases() {
        if (syncing) return;
        syncing = true;
        try {
          const fns = window.firebaseFns;
          const pid = (typeof playerId !== 'undefined' && playerId) ? playerId : null;
          if (!fns || !window.firebaseDB || !pid || typeof state === 'undefined' || !state) return;
          if (window.greedyOwnership && window.greedyOwnership.ensure) await window.greedyOwnership.ensure();
          const snap = await fns.getDocs(fns.collection(window.firebaseDB, 'purchases', pid, 'items'));
          if (!state.webPurchases || typeof state.webPurchases !== 'object') state.webPurchases = {};
          let n = 0;
          snap.forEach((d) => {
            const prod = d.data() && d.data().productId;
            if (!prod || state.webPurchases[d.id]) return;
            if (prod === 'ceo_pass') { state.webPurchases[d.id] = prod; return; } // lo maneja el estado del pase (abajo)
            try { grantProduct(prod); } catch (e) { console.warn('[stripe] grant', prod, e); return; }
            state.webPurchases[d.id] = prod;
            n++;
          });
          // CEO PASS: mientras la suscripción esté al día, se extiende 7 días (igual que en Android).
          try {
            const ps = await fns.getDoc(fns.doc(window.firebaseDB, 'purchases', pid, 'pass', 'current'));
            const pd = ps.exists() ? ps.data() : null;
            webPass = pd;
            if (pd && pd.active && Number(pd.currentPeriodEnd || 0) * 1000 > Date.now()) {
              const was = typeof isCeoPassActive === 'function' && isCeoPassActive();
              grantProduct('ceo_pass');
              if (!was) n++;
            }
          } catch (e) { console.warn('[stripe] pass', e && (e.code || e.message)); }
          safe(renderPassManage);
          if (n) {
            checkoutPendingUntil = 0;
            safe(() => toast(es() ? '🎉 ¡Compra recibida! Gracias, CEO' : '🎉 Purchase received! Thank you, CEO', 'success'));
            safe(() => save());
            safe(() => { if (typeof scheduleCloudSave === 'function') scheduleCloudSave(); });
            safe(() => { if (typeof render === 'function') render(); });
          }
        } catch (e) {
          console.warn('[stripe] sync', e && (e.code || e.message));
        } finally { syncing = false; }
      }
      window.greedySyncWebPurchases = syncWebPurchases;
      // Gestionar/cancelar el CEO PASS (portal de Stripe), en Ajustes → Cuenta.
      let webPass = null;
      function renderPassManage() {
        const link = document.getElementById('linkGoogleBtn');
        const sec = link && link.closest('.modal-section');
        if (!sec) return;
        let b = document.getElementById('managePassBtn');
        const show = !!(webPass && webPass.customerId);
        if (!show) { if (b) b.style.display = 'none'; return; }
        if (!b) {
          b = document.createElement('button');
          b.className = 'modal-btn';
          b.id = 'managePassBtn';
          b.style.cssText = 'margin:6px 0 0 0;font-size:11px';
          b.onclick = openPassPortal;
          sec.appendChild(b);
        }
        b.style.display = '';
        const end = Number(webPass.currentPeriodEnd || 0) * 1000;
        const date = end ? new Date(end).toLocaleDateString(es() ? 'es' : 'en') : '';
        b.textContent = (es() ? '👑 GESTIONAR CEO PASS' : '👑 MANAGE CEO PASS') +
          (date ? (webPass.cancelAtPeriodEnd ? (es() ? ' (termina ' : ' (ends ') : (es() ? ' (renueva ' : ' (renews ')) + date + ')' : '');
      }
      async function openPassPortal() {
        const user = window.firebaseAuth && window.firebaseAuth.currentUser;
        const pid = (typeof playerId !== 'undefined' && playerId) ? playerId : null;
        if (!user || !pid) return;
        const w = window.open('', '_blank');
        try {
          const token = await user.getIdToken();
          const r = await fetch(STRIPE_PORTAL_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
            body: JSON.stringify({ playerId: pid, lang: es() ? 'es' : 'en' }),
          });
          const d = await r.json().catch(() => null);
          if (d && d.url) { if (w) w.location.href = d.url; else window.location.href = d.url; return; }
        } catch (e) {}
        if (w) w.close();
        safe(() => toast(es() ? '❌ No se pudo abrir la gestión de la suscripción. Escríbenos a vellmarkstudios@gmail.com' : "❌ Couldn't open subscription management. Email us at vellmarkstudios@gmail.com", 'danger'));
      }
      { const sb = document.getElementById('settingsBtn'); if (sb) sb.addEventListener('click', () => setTimeout(() => safe(renderPassManage), 120)); }
      setInterval(syncWebPurchases, 6 * 60 * 60 * 1000);
      setTimeout(syncWebPurchases, 12000);
      setInterval(() => { if (Date.now() < checkoutPendingUntil) syncWebPurchases(); }, 8000);
      window.addEventListener('focus', () => { if (Date.now() < checkoutPendingUntil) syncWebPurchases(); });
      document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() < checkoutPendingUntil) syncWebPurchases(); });
    }
    if (!GreedyPlatform.purchasesEnabled) {
      // Precios en $ fuera del market (ej. skins premium en el modal de Skins): en anuncios, o nada.
      wrapGlobal('priceLabel', () => function (productId) {
        if (!GreedyPlatform.adsEnabled) return '';
        const price = catalogPrice(String(productId || ''));
        return price === null ? '' : '📺×' + adsForPrice(price);
      });
      if (GreedyPlatform.adsEnabled) {
        wrapGlobal('mockPurchaseConfirm', () => async function (name, price, productId) {
          if (adsOffByPortal) { toastNoStore(); return false; }
          return unlockWithAds(name, productId);
        });
        // El bono de "primera compra -50%" es de Android: un desbloqueo con anuncios no lo consume.
        wrapGlobal('markFirstPurchase', () => function () {});
        wrapGlobal('renderMarket', (orig) => function (tab) {
          if (tab && !AD_UNLOCK_TABS.includes(tab)) tab = tab === 'pass' ? 'skins' : 'frames';
          if (!tab && !AD_UNLOCK_TABS.includes(currentMarketTab)) tab = 'frames';
          const r = orig.call(this, tab);
          relabelMarket();
          return r;
        });
        wrapGlobal('openModal', (orig) => function (id) {
          if (id === 'marketModal' && adsOffByPortal) { toastNoStore(); return; }
          if (id === 'marketModal') {
            if (!AD_UNLOCK_TABS.includes(currentMarketTab)) {
              safe(() => renderMarket(currentMarketTab === 'pass' ? 'skins' : 'frames'));
            }
            const hint = document.querySelector('#marketModal [data-i18n="marketHint"]');
            if (hint) hint.textContent = es() ? 'Contenido premium: desbloquéalo viendo anuncios.' : 'Premium content: unlock it by watching ads.';
          }
          return orig.apply(this, arguments);
        });
        document.documentElement.classList.add('web-ad-store');
      } else {
        wrapGlobal('mockPurchaseConfirm', () => async function () { toastNoStore(); return false; });
        wrapGlobal('openMarket', () => function () { toastNoStore(); });
        wrapGlobal('openModal', (orig) => function (id) {
          if (id === 'marketModal') { toastNoStore(); return; }
          return orig.apply(this, arguments);
        });
        document.documentElement.classList.add('web-no-store');
      }
    }

    // 1b) Sin notificaciones del navegador (los portales las bloquean; la web no las usa).
    wrapGlobal('requestNotifPermission', () => async function () { return false; });
    wrapGlobal('sendPushNotif', () => function () {});

    // 2) La versión web siempre es la última: nunca mostrar "actualiza desde Google Play".
    wrapGlobal('checkForceUpdate', () => async function () { return false; });
    wrapGlobal('checkAppUpdate', () => async function () {});

    // 3) Invitaciones: link de la plataforma en vez de Play Store.
    wrapGlobal('shareInviteLink', (orig) => async function () {
      const refId = (typeof playerId !== 'undefined' && playerId) || '';
      const link = refId ? await GreedyPlatform.getInviteLink(refId) : null;
      if (!link) {
        // En un portal, el link "propio" sería la URL interna del iframe: mejor avisar.
        if (NAME !== 'web') {
          safe(() => toast(es() ? 'No se pudo crear el link de invitación. Intenta de nuevo.' : 'Could not create the invite link. Try again.', 'warn'));
          return;
        }
        return orig.apply(this, arguments);
      }
      const text = es()
        ? `🎮 ¡Únete conmigo en GREEDY CEO! Construye tu imperio idle. ${link}`
        : `🎮 Join me in GREEDY CEO! Build your idle empire. ${link}`;
      if (navigator.share) {
        try { await navigator.share({ title: 'GREEDY CEO', text, url: link }); return; }
        catch (e) { if (e && e.name === 'AbortError') return; }
      }
      safe(() => copyToClipboard(text));
    });
    wrapGlobal('checkReferralFromURL', (orig) => async function () {
      await GreedyPlatform.ready;
      const ref = GreedyPlatform.getInviteParam('ref');
      if (ref && !new URLSearchParams(location.search).get('ref')) {
        safe(() => {
          const u = new URL(location.href);
          u.searchParams.set('ref', ref);
          history.replaceState(history.state, '', u.toString());
        });
      }
      return orig.apply(this, arguments);
    });

    // 3b) Mientras se carga la partida de la cuenta, no subir la partida vacía a la nube ni al ranking.
    wrapGlobal('checkCloudSyncOnLoad', (orig) => async function () {
      // Partida apartada que se restauró: preguntar siempre si hay una en la nube (marca del juego "id:1").
      // Solo la página que ya corre con ese playerId (la vieja, con otro, no la toca). Si la página que
      // corre con la partida local es de otra, o la nube se baja igual (carga forzada), la marca sobra.
      const ask = ls.get(ASK_CLOUD_KEY);
      const pid = (typeof playerId !== 'undefined') ? playerId : null;
      if (ask && pid) {
        if (ask === pid) {
          if (!isForcedLoadPending()) ls.set('gceo_cloud_pending', ask + ':1');
          ls.del(ASK_CLOUD_KEY);
        } else if (ls.get(PID_KEY) === pid) {
          ls.del(ASK_CLOUD_KEY);
        }
      }
      if (isForcedLoadPending()) { await runForcedCloudLoad(); return 'use_local'; }
      return orig.apply(this, arguments);
    });
    wrapGlobal('cloudSave', (orig) => async function () {
      if (isForcedLoadPending()) return false;
      return orig.apply(this, arguments);
    });
    wrapGlobal('uploadScore', (orig) => async function () {
      if (isForcedLoadPending()) {
        // Sin mover el throttle, tick() lo volvía a llamar en cada cuadro: reintentar en 1 min.
        safe(() => { lastUploadAt = Date.now() - 1800000 + 60000; });
        return;
      }
      return orig.apply(this, arguments);
    });

    // 3c) Funciones online (ranking, chat, corps, espiar): si el servidor no responde
    //     (sin internet, o Poki bloqueando Firebase) avisar en vez de abrir pantallas vacías.
    wrapGlobal('ensurePlayerNick', (orig) => function (onDone) {
      const self = this;
      const args = arguments;
      serverReachable().then((ok) => {
        if (ok) return orig.apply(self, args);
        safe(() => toast(es()
          ? '📡 Sin conexión con el servidor: las funciones online no están disponibles ahora'
          : '📡 No connection to the server: online features are unavailable right now', 'warn'));
      });
    });

    // 4) Nick sugerido = usuario de CrazyGames (si está logueado).
    // 3d) Web propia e itch.io: la cuenta de Google lleva la misma partida a todos lados (web, itch.io, Android).
    if (NAME === 'web') {
      wrapGlobal('renderAccountStatus', (orig) => function () {
        const r = orig.apply(this, arguments);
        safe(() => {
          if (typeof isGoogleLinked === 'function' && !isGoogleLinked() && !isSocialBlockedByAge()) {
            const box = document.getElementById('accountStatusBox');
            if (box) box.innerHTML = '⚠️ ' + (es()
              ? 'No vinculada<br><span style="font-size:10px;opacity:0.7">Vincula Google para tener la misma partida en greedyceo.com, itch.io y Android</span>'
              : 'Not linked<br><span style="font-size:10px;opacity:0.7">Link Google to keep the same save on greedyceo.com, itch.io and Android</span>');
          }
        });
        return r;
      });
      // Una sola vez, tras 10 min de juego sin vincular: aviso que abre Ajustes.
      setInterval(() => safe(() => {
        if (typeof state === 'undefined' || !state || Number(state.playTime) < 600) return;
        if (localStorage.getItem('gc_link_nudge') === '1') return;
        if (typeof isGoogleLinked !== 'function' || isGoogleLinked() || isSocialBlockedByAge()) return;
        if (document.querySelector('.modal.show, .modal.open')) return;
        localStorage.setItem('gc_link_nudge', '1');
        toast(es()
          ? '🔗 Guarda tu imperio en todos lados: Ajustes → Vincular cuenta Google'
          : '🔗 Keep your empire everywhere: Settings → Link Google account', 'success');
      }), 30000);
      // Una sola vez, tras 20 min de juego en un teléfono Android: invitación a ser tester de la app.
      setInterval(() => safe(() => {
        if (typeof state === 'undefined' || !state || Number(state.playTime) < 1200) return;
        if (!/Android/i.test(navigator.userAgent || '')) return;
        if (localStorage.getItem('gc_beta_invite') === '1') return;
        if (document.querySelector('.modal-bg.show, .modal.show, .modal.open')) return;
        localStorage.setItem('gc_beta_invite', '1');
        customConfirm(es()
          ? 'Greedy CEO tiene app de Android en Google Play (beta).\n\nÚnete como tester: la tienes antes que nadie y tu partida se sincroniza con Google.'
          : 'Greedy CEO has an Android app on Google Play (beta).\n\nJoin as a tester: get it before everyone else, and your save syncs with Google.', {
          title: '📲 ' + (es() ? 'SÉ TESTER DE ANDROID' : 'BE AN ANDROID TESTER'),
          okText: es() ? 'QUIERO SER TESTER' : 'JOIN THE BETA',
          cancelText: es() ? 'AHORA NO' : 'NOT NOW',
        }).then(ok => { if (ok) window.open('https://greedyceo.com/beta.html' + (es() ? '?lang=es' : ''), '_blank', 'noopener'); });
      }), 30000);
    }

    // 3e) greedyceo.com: Google en un toque (One Tap). Si el jugador ya vinculó Google en otro sitio
    //     (itch.io, Android), aquí lo reconoce y carga su partida; las siguientes veces entra solo (auto_select).
    //     Solo en la página principal (no dentro de un iframe): itch.io no le da ese permiso a los juegos.
    if (NAME === 'web' && window.top === window && /(^|.)greedyceo.com$/.test(location.hostname)) {
      const ONE_TAP_CLIENT = '1094072273710-6mgqmmjon9sp81pnsm5q643albc04uih.apps.googleusercontent.com';
      let oneTapTried = false;
      const oneTapTimer = setInterval(() => safe(() => {
        if (oneTapTried) { clearInterval(oneTapTimer); return; }
        if (typeof state === 'undefined' || !state || !state.ageGateDone) return;
        if (!window.firebaseReady || !window.firebaseAuth || !window.firebaseAuthFns) return;
        if (isSocialBlockedByAge() || (typeof isGoogleLinked === 'function' && isGoogleLinked())) { oneTapTried = true; return; }
        // Otra ventana abierta (que no sea la bienvenida): esperar.
        const open = document.querySelector('.modal-bg.show');
        if (open && open.id !== 'welcomeBackModal') return;
        oneTapTried = true;
        const s = document.createElement('script');
        s.src = 'https://accounts.google.com/gsi/client';
        s.async = true;
        s.onload = () => safe(() => {
          google.accounts.id.initialize({
            client_id: ONE_TAP_CLIENT,
            auto_select: true,
            cancel_on_tap_outside: false,
            use_fedcm_for_prompt: true,
            itp_support: true,
            callback: async (resp) => {
              try {
                const fns = window.firebaseAuthFns;
                const res = await fns.signInWithCredential(window.firebaseAuth, fns.GoogleAuthProvider.credential(resp.credential));
                window._gceoPresetGoogleCred = { email: res.user.email, uid: res.user.uid, displayName: res.user.displayName };
                const wb = document.getElementById('welcomeBackModal');
                if (wb) wb.classList.remove('show');
                if (typeof linkGoogleAccount === 'function') linkGoogleAccount();
              } catch (e) { console.warn('[oneTap]', e && (e.code || e.message)); }
            },
          });
          google.accounts.id.prompt();
        });
        document.head.appendChild(s);
      }), 1500);
    }

    // 3f) Web propia e itch.io: botón "Apoya el juego" en Ajustes (donación por itch.io, lo que quieras).
    //     Solo aquí: en Android lo prohíbe Google Play y en los portales no se puede enlazar afuera.
    if (NAME === 'web') {
      const addSupport = () => safe(() => {
        if (document.getElementById('supportGameBtn')) return;
        const anchor = document.getElementById('pasteBackupCodeBtn');
        const section = anchor && anchor.closest('.modal-section');
        if (!section || !section.parentNode) return;
        const box = document.createElement('div');
        box.className = 'modal-section';
        box.innerHTML = '<button class="modal-btn" id="installAppBtn" style="margin:0 0 8px 0;font-size:11px"></button>' +
          '<button class="modal-btn" id="supportGameBtn" style="margin:0;font-size:11px"></button>' +
          '<div id="supportGameHint" style="font-size:9px;opacity:0.6;text-align:center;margin-top:4px;line-height:1.4"></div>';
        section.parentNode.insertBefore(box, section.nextSibling);
        const btn = box.querySelector('#supportGameBtn');
        const hint = box.querySelector('#supportGameHint');
        const label = () => {
          box.querySelector('#installAppBtn').textContent = es() ? '📲 APP DE ANDROID (SÉ TESTER)' : '📲 ANDROID APP (JOIN THE BETA)';
          btn.textContent = es() ? '☕ APOYA EL JUEGO' : '☕ SUPPORT THE GAME';
          hint.textContent = es() ? 'Greedy CEO es gratis y lo hace una sola persona. Cualquier aporte ayuda a que siga creciendo.'
            : 'Greedy CEO is free and made by one person. Any tip helps keep it growing.';
        };
        label();
        btn.onclick = () => window.open('https://vellmark-studios.itch.io/greedy-ceo/donate', '_blank', 'noopener');
        // Instalar la app de Android (en greedyceo.com quien ya jugó entra directo al juego y no ve la portada).
        const inst = box.querySelector('#installAppBtn');
        inst.onclick = () => window.open('https://greedyceo.com/beta.html' + (es() ? '?lang=es' : ''), '_blank', 'noopener');
        const sb = document.getElementById('settingsBtn');
        if (sb) sb.addEventListener('click', () => setTimeout(label, 60));
      });
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addSupport); else addSupport();
    }

    // 3g) Dentro de un iframe (itch.io) el login con ventana de Firebase falla: el navegador bloquea el
    //     almacenamiento de terceros y el resultado no vuelve. Se abre greedyceo.com/link-google.html (primer nivel),
    //     que devuelve solo la credencial de Google a esta ventana; aquí se entra a Firebase con ella.
    if (NAME === 'web' && window.top !== window) {
      wrapGlobal('signInWithGoogleMock', (orig) => async function () {
        if (window._gceoPresetGoogleCred) return orig.apply(this, arguments);
        const fns = window.firebaseAuthFns;
        if (!fns || !window.firebaseAuth) return orig.apply(this, arguments);
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        const st = Array.from(bytes, (b) => (b % 36).toString(36)).join('') + Date.now().toString(36);
        const url = 'https://greedyceo.com/link-google.html?origin=' + encodeURIComponent(location.origin) +
          '&state=' + st + '&lang=' + (es() ? 'es' : 'en');
        const w = window.open(url, 'gceo_google_link', 'width=460,height=620');
        if (!w) {
          safe(() => toast(es() ? 'Permite las ventanas emergentes para vincular Google' : 'Allow pop-ups to link Google', 'warn'));
          return null;
        }
        const idToken = await new Promise((resolve) => {
          let finished = false;
          const end = (v) => { if (finished) return; finished = true; window.removeEventListener('message', onMsg); clearInterval(poll); clearTimeout(tmo); resolve(v); };
          const onMsg = (ev) => {
            if (ev.origin !== 'https://greedyceo.com' && ev.origin !== 'https://www.greedyceo.com') return;
            const d = ev.data || {};
            if (d.type !== 'gceo-google-credential' || d.state !== st || typeof d.idToken !== 'string') return;
            end(d.idToken);
          };
          window.addEventListener('message', onMsg);
          // Ventana cerrada sin terminar: cancelado (se da un margen por si el mensaje llega justo al cerrar).
          const poll = setInterval(() => { try { if (w.closed) setTimeout(() => end(null), 1500); } catch (e) {} }, 700);
          const tmo = setTimeout(() => end(null), 5 * 60 * 1000);
        });
        if (!idToken) return null;
        try {
          const res = await fns.signInWithCredential(window.firebaseAuth, fns.GoogleAuthProvider.credential(idToken));
          return { email: res.user.email, uid: res.user.uid, displayName: res.user.displayName };
        } catch (e) {
          console.warn('[googleLink] credential', e && (e.code || e.message));
          return null;
        }
      });
    }

    wrapGlobal('showNickModal', (orig) => function (suggestion, isChange, onDone) {
      if (!isChange && GreedyPlatform.cachedUsername) {
        suggestion = sanitizeNick(GreedyPlatform.cachedUsername) || suggestion;
      }
      return orig.call(this, suggestion, isChange, onDone);
    });

    // 5) Silencio pedido por la plataforma: el audio del juego arranca con el primer toque.
    wrapGlobal('initAudio', (orig) => function () {
      const r = orig.apply(this, arguments);
      applyPlatformVolume();
      return r;
    });

    // 6) Anuncio intersticial tras un prestige (pausa natural) y "happytime" al ascender.
    wrapGlobal('doPrestige', (orig) => function () {
      const before = (typeof state !== 'undefined' && state) ? state.resets : null;
      const r = orig.apply(this, arguments);
      if (before !== null && state.resets > before) setTimeout(() => GreedyPlatform.showMidgame(), 3300);
      return r;
    });
    wrapGlobal('doAscend', (orig) => function () {
      const before = (typeof state !== 'undefined' && state) ? (Number(state.ascensions) || 0) : null;
      const r = orig.apply(this, arguments);
      if (before !== null && (Number(state.ascensions) || 0) > before) GreedyPlatform.happytime(); // solo si ascendió
      return r;
    });
  }
})();
