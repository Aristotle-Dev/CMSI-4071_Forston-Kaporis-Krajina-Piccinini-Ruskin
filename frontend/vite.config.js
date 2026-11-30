import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  // Defaults to the deployed backend. To use the local emulator, add this
  // to frontend/.env.local:
  //   API_PROXY_TARGET=http://127.0.0.1:5001/gather-0/us-central1
  const env = loadEnv(mode, import.meta.dirname, 'API_')

  return {
    plugins: [react()],
    server: {
      // Must match APP_URL in Backend/functions/.env.gather-0, which is
      // where Brightspace sends users back to.
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': {
          target:
            env.API_PROXY_TARGET ||
            'https://us-central1-gather-0.cloudfunctions.net',
          changeOrigin: true,
        },
      },
    },
  }
})
