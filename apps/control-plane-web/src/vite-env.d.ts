/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_OIDC_PROVIDER?: string;
  readonly VITE_DEV_IDENTITY_URL?: string;
  readonly VITE_COGNITO_DOMAIN?: string;
  readonly VITE_OIDC_CLIENT_ID?: string;
  readonly VITE_OIDC_AUTHORIZE_URL?: string;
  readonly VITE_OIDC_TOKEN_URL?: string;
  readonly VITE_OIDC_LOGOUT_URL?: string;
  readonly VITE_OIDC_SCOPE?: string;
  readonly VITE_CELL_WEB_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
