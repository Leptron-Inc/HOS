/** Sign-in through the configured identity provider (authorization code flow with PKCE). */
export function SignIn(props: {
  readonly available: boolean;
  readonly error: string | null;
  readonly onSignIn: () => void;
}) {
  if (!props.available) {
    return (
      <section className="panel">
        <h1>Sign in</h1>
        <p>Sign-in is not available: no identity provider is configured for this deployment.</p>
      </section>
    );
  }
  return (
    <section className="panel" aria-labelledby="signin-heading">
      <h1 id="signin-heading">Sign in</h1>
      <p>You will be sent to your organization's sign-in page and brought back here.</p>
      {import.meta.env.DEV && (
        <p className="notice">
          Development: the local identity service accepts any user name. It is never available in
          production.
        </p>
      )}
      <div className="actions">
        <button type="button" onClick={props.onSignIn}>
          Sign in
        </button>
      </div>
      {props.error !== null && <p className="error">{props.error}</p>}
    </section>
  );
}
