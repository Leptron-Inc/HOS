import { useState, type FormEvent } from 'react';
import { devSignIn } from '../auth/session';

/** Development sign-in through the local identity issuer; production waits for the provider (D-021). */
export function SignIn(props: { readonly onToken: (token: string) => void }) {
  const [subject, setSubject] = useState('');
  const [error, setError] = useState<string | null>(null);
  if (!import.meta.env.DEV) {
    return (
      <section className="panel">
        <h1>Sign in</h1>
        <p>Sign-in is not available: no identity provider is configured for this deployment.</p>
      </section>
    );
  }
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setError(null);
    devSignIn(subject.trim())
      .then(props.onToken)
      .catch(() => setError('Sign-in failed. Is the development identity issuer running?'));
  };
  return (
    <section className="panel" aria-labelledby="signin-heading">
      <h1 id="signin-heading">Sign in</h1>
      <p className="notice">
        Development sign-in: the local identity issuer signs a token for any user name. It is not
        available in production.
      </p>
      <form onSubmit={submit} className="form">
        <label className="field">
          User name
          <input
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            pattern="[A-Za-z0-9@._:-]{1,200}"
            required
            autoComplete="username"
          />
        </label>
        <div className="actions">
          <button type="submit">Sign in</button>
        </div>
      </form>
      {error !== null && <p className="error">{error}</p>}
    </section>
  );
}
