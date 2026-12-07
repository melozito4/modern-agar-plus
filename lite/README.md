# agar.io Full Map + Zoom

O agar.io normal, com só duas coisas a mais:

- **zoom out ilimitado** — a roda do rato faz o zoom do jogo até ao limite dele e depois continua (até x0.03); a célula segue o rato normalmente com o zoom;
- **full map** — 18 espectadores (3×6) mostram o mapa inteiro à volta da tua visão. **Alt+M** liga/desliga (fica guardado). Em baixo à esquerda aparece `Full map on (n/18) · Alt+M · zoom x…`.

Não substitui nada do jogo: o core continua com a sua própria ligação ao servidor; a extensão só escuta essa ligação e envolve (não troca) o `WebSocket.prototype.send`, o `requestAnimationFrame` e o canvas. Por isso pode ir junto com outras extensões que também mexam nessas coisas.

## Instalar sozinha

1. `chrome://extensions` → ligar **Modo de programador**.
2. **Carregar sem compactação** → escolher a pasta `lite/dist`.

## Juntar a outra extensão

Copia `lite/dist/maplus-lite.js` para a pasta da outra extensão e acrescenta ao `manifest.json` dela (Manifest V3, Chrome 111+):

```json
"content_scripts": [
  {
    "matches": ["*://agar.io/*", "*://*.agar.io/*"],
    "js": ["maplus-lite.js"],
    "run_at": "document_start",
    "world": "MAIN"
  }
]
```

Se a extensão já tiver `content_scripts`, junta só este objeto à lista. Tem de ser `"world": "MAIN"` e `"run_at": "document_start"` (tem de estar na página antes do jogo abrir a ligação e o wasm).

Com o userscript completo **Modern Agar Plus** instalado, esta não faz nada (o userscript já tem as duas coisas).

## Notas

- O full map abre 18 ligações de espectador ao mesmo servidor; o servidor limita ligações por IP, por isso com muitas outras ligações (bots, multibox) podem aparecer menos de 18.
- Construída com `node tools/build-lite.js` a partir de `src/proto.js`, `lite/head.js`, `lite/tail.js` e do código do full map em `src/plus.js`.
