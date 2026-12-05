/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_OPENAI_API_KEY?: string
  readonly VITE_OPENAI_MODEL?: string
  readonly VITE_OPENAI_TEMPERATURE?: string
  readonly VITE_API_URL?: string
  readonly VITE_WS_URL?: string
  readonly VITE_BROWSER_TYPE?: string
  readonly VITE_BROWSER_HEADLESS?: string
  readonly VITE_BROWSER_VIEWPORT_WIDTH?: string
  readonly VITE_BROWSER_VIEWPORT_HEIGHT?: string
  readonly VITE_BROWSER_TIMEOUT?: string
  readonly VITE_DEFAULT_THEME?: string
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}

// Build-time constants injected by Vite's `define` block. See
// vite.config.ts.
declare const __BUILD_VERSION__: string
declare const __BUILD_COMMIT__: string
declare const __BUILD_TIMESTAMP__: string
declare const __BUILD_NUMBER__: string
// The auto-generated change list, as a JSON string.
// VersionInfo JSON.parses it into a ChangeList at module load.
declare const __BUILD_CHANGES__: string
