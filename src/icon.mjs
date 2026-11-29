// src/icon.mjs —— 插件图标（SVG data URI，≤1MB）

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
    <stop offset="0" stop-color="#2f6bff"/><stop offset="1" stop-color="#16b6ff"/>
  </linearGradient></defs>
  <rect width="64" height="64" rx="14" fill="url(#g)"/>
  <path d="M20 42a9 9 0 0 1-1-17.9 12.4 12.4 0 0 1 23.3 3.2A7.8 7.8 0 0 1 41.5 42z"
        fill="#fff" fill-opacity="0.95"/>
  <path d="M41 26.5l1.8 4.4 4.4 1.8-4.4 1.8L41 39l-1.8-4.5-4.4-1.8 4.4-1.8z" fill="#2f6bff"/>
  <circle cx="24" cy="33.5" r="2" fill="#2f6bff" fill-opacity="0.7"/>
  <circle cx="30" cy="33.5" r="2" fill="#2f6bff" fill-opacity="0.4"/>
</svg>`

export const ICON = `data:image/svg+xml;base64,${Buffer.from(SVG, "utf8").toString("base64")}`
