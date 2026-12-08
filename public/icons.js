// Inline SVG icons for the resource bar and the Infrastructure panel (48x48 viewBox).
window.Icons = (function () {
  const svg = (inner) => `<svg viewBox="0 0 48 48" fill="none" stroke="#000" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round">${inner}</svg>`;
  const ingot = (x, y) => `<path d="M${x} ${y} l5 -6 h18 l-5 6z" fill="#ffe27a"/><path d="M${x} ${y} h18 v8 h-18z" fill="#e0a92b"/><path d="M${x + 18} ${y} l5 -6 v8 l-5 6z" fill="#b57f17"/>`;
  const pins = (a, b, v) => { let o = ''; for (let i = 0; i < 5; i++) { const p = 15 + i * 4.5; o += v ? `<path d="M${p} ${a}v-4M${p} ${b}v4"/>` : `<path d="M${a} ${p}h-4M${b} ${p}h4"/>`; } return o; };
  return {
    gold: svg(ingot(6, 33) + ingot(21, 33) + ingot(13, 23)),
    chips: svg(pins(12, 36, true) + pins(12, 36, false) + '<rect x="12" y="12" width="24" height="24" rx="2" fill="#3e4a58"/><rect x="18" y="18" width="12" height="12" fill="#7fe3c4" stroke-width="1.2"/><path d="M14 14h4" stroke="#fff" stroke-width="1.5"/>'),
    compute: svg('<rect x="5" y="7" width="29" height="21" rx="2" fill="#4a5a70"/><rect x="8" y="10" width="23" height="15" fill="#6fd0ff" stroke-width="1.2"/><path d="M14 28l-3 6h12l-3-6" fill="#8b97a6"/><path d="M26 36l4-5h14l-4 5z" fill="#c4ccd6"/><path d="M36 14h8v10h-8z" fill="#8b97a6"/><path d="M12 15h10M12 19h14" stroke="#0b3a55" stroke-width="1.4"/>'),
    money: svg('<path d="M6 20l22-8 14 4-22 9z" fill="#5fae5a"/><path d="M6 20v7l20 8v-7z" fill="#3f8a3c"/><path d="M26 28l16-8v7l-16 8z" fill="#2f6e30"/><path d="M13 21l10-3" stroke-width="1.2"/><circle cx="26" cy="22" r="4.5" fill="#cdeccb" stroke-width="1.3"/><path d="M26 19.5v5M27.6 20.5c-1-.8-3-.5-3 .6s3.2.9 3.2 2.1-2.2 1.2-3.2.4" stroke-width="1.1"/>'),
    support: svg('<path d="M24 41C10 31 6 23 6 17c0-5 4-9 9-9 4 0 7 2 9 6 2-4 5-6 9-6 5 0 9 4 9 9 0 6-4 14-18 24z" fill="#ff5d73"/><path d="M13 14c2-2 5-2 7 1" stroke="#ffd0d6" stroke-width="2"/>'),
    wall: svg('<path d="M5 18l8-6h30l-8 6z" fill="#c4c0b6"/><path d="M5 18h30v18H5z" fill="#9a968c"/><path d="M35 18l8-6v18l-8 6z" fill="#76726a"/><path d="M5 24h30M5 30h30M15 18v6M25 18v6M10 24v6M20 24v6M30 24v6M15 30v6M25 30v6" stroke-width="1.2"/>'),
    moat: svg('<path d="M4 14h40v8H4z" fill="#8a7650"/><path d="M4 34h40v8H4z" fill="#8a7650"/><path d="M4 22h40v12H4z" fill="#3c8fd0"/><path d="M8 27q4-3 8 0t8 0 8 0 8 0M12 31q4-3 8 0t8 0 8 0" stroke="#d7efff" stroke-width="1.6"/>'),
    armed: svg('<path d="M5 24l8-5h30l-8 5z" fill="#7a8794"/><path d="M5 24h30v14H5z" fill="#566270"/><path d="M35 24l8-5v14l-8 5z" fill="#3e4853"/><circle cx="22" cy="17" r="7" fill="#c0352f"/><path d="M26 15l16-6 2 4-16 6z" fill="#30363d"/><circle cx="22" cy="17" r="2.5" fill="#ffd54f" stroke-width="1"/><path d="M9 30h4M17 30h4M25 30h4" stroke="#aeb7c2" stroke-width="1.4"/>'),
    mine: svg('<circle cx="24" cy="27" r="16" fill="#6b5236"/><circle cx="24" cy="27" r="10" fill="#17120d"/><path d="M12 12l12 10 12-10" stroke-width="2.4" fill="none"/><circle cx="24" cy="10" r="4" fill="#ffd54f"/><path d="M18 33l4-5M26 31l3-4" stroke="#ffd54f" stroke-width="2.4"/><circle cx="33" cy="24" r="2" fill="#ffd54f" stroke-width="1"/>'),
  };
})();
