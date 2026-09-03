import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
export default defineConfig({plugins:[react()],server:{proxy:{'/v1':{target:process.env.API_URL??'http://127.0.0.1:4100',changeOrigin:true}}},build:{outDir:'dist'}});
