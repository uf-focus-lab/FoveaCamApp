declare namespace NodeJS {
  interface ProcessEnv {
    VITE_DEV_SERVER_URL: string
    VSCODE_DEBUG?: 'true'
    APP_ROOT: string
    /** /dist/ or /public/ */
    VITE_PUBLIC: string
  }
}
