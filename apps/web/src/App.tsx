import { useEffect, useState } from 'react';
import { createSession, currentPath } from './auth/session';
import { ApiStatus } from './components/ApiStatus';
import { SignIn } from './components/SignIn';
import { AcceptInvitation, Workspace } from './components/Workspace';

const apiBaseUrl = import.meta.env.VITE_API_BASE_URL ?? '/api';

/** An invitation link from Leptron: `?organization=<id>#invitation=<token>` (the token stays out of server logs). */
function invitationFromLocation(): { organizationId: string; token: string } | null {
  const organizationId = new URLSearchParams(window.location.search).get('organization');
  const token = new URLSearchParams(window.location.hash.slice(1)).get('invitation');
  return organizationId !== null && token !== null ? { organizationId, token } : null;
}

const auth = createSession();

export function App() {
  const [token, setToken] = useState<string | null>(null);
  const [completing, setCompleting] = useState(() => auth?.isCallback() ?? false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const [invitation, setInvitation] = useState(invitationFromLocation);

  // Returning from the identity provider: exchange the code (PKCE), then restore the location.
  useEffect(() => {
    if (auth === null || !auth.isCallback()) return;
    auth
      .completeCallback()
      .then((value) => {
        setToken(value);
        setInvitation(invitationFromLocation());
      })
      .catch(() => setSignInError('Sign-in did not complete. Please try again.'))
      .finally(() => setCompleting(false));
  }, []);

  // Refresh the in-memory token before it expires; a refused refresh signs the user out.
  useEffect(() => {
    if (auth === null || token === null) return undefined;
    const wait = auth.msUntilRefresh();
    if (wait === null) return undefined;
    const timer = setTimeout(() => {
      void auth.refresh().then(setToken);
    }, wait);
    return () => clearTimeout(timer);
  }, [token]);

  const signOut = () => {
    setToken(null);
    auth?.signOut(`${window.location.origin}/`);
  };
  const invitationDone = () => {
    window.history.replaceState(null, '', window.location.pathname);
    setInvitation(null);
  };

  const signedIn = token !== null && !completing && invitation === null;
  const brand = (
    <div className="brand">
      <span className="brand__mark" aria-hidden="true">
        H
      </span>
      <div>
        <p className="brand__name">HOS</p>
        <p className="brand__tagline">Hotel operating system by Leptron</p>
      </div>
    </div>
  );

  if (!signedIn || token === null) {
    return (
      <div className="auth">
        <div className="auth__card">
          {brand}
          {completing ? (
            <p className="muted">Signing in…</p>
          ) : token === null ? (
            <SignIn
              available={auth !== null}
              error={signInError}
              onSignIn={() => void auth?.signIn(currentPath())}
            />
          ) : (
            invitation !== null && (
              <AcceptInvitation
                baseUrl={apiBaseUrl}
                token={token}
                organizationId={invitation.organizationId}
                invitation={invitation.token}
                onDone={invitationDone}
              />
            )
          )}
          <div className="actions">
            <ApiStatus baseUrl={apiBaseUrl} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app">
      <aside className="sidebar">
        {brand}
        <p className="sidebar__label">Property</p>
        <div className="nav" id="app-nav" />
        <div className="sidebar__foot">© Leptron</div>
      </aside>
      <div className="main">
        <header className="topbar">
          <div className="topbar__context">
            <h2 className="topbar__title">Hotel operations</h2>
          </div>
          <div className="header__actions">
            <ApiStatus baseUrl={apiBaseUrl} />
            <button type="button" className="secondary" onClick={signOut}>
              Sign out
            </button>
          </div>
        </header>
        <main className="content">
          <Workspace baseUrl={apiBaseUrl} token={token} />
        </main>
      </div>
    </div>
  );
}
