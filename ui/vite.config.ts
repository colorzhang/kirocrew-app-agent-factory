import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The page is an ES module the Kiro Crew dashboard mounts (app.json ui.entry, relative to ui/). React and the App SDK
// come from the host at runtime, so they stay out of the bundle.
export default defineConfig({
  plugins: [react()],
  build: {
    lib: {
      entry: 'src/App.tsx',
      formats: ['es'],
      fileName: () => 'index.mjs',
    },
    outDir: 'dist',
    rollupOptions: {
      external: [
        'react', 'react-dom', 'react/jsx-runtime',
        '@kirocrew/app-sdk', '@kirocrew/app-sdk/ui', 'lucide-react',
      ],
    },
  },
})
