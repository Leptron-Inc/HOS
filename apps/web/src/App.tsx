import { useState } from 'react';
import { storedToken, storeToken } from './auth/session';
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

export function App() {
  const [token, setToken] = useState<string | null>(() => storedToken());
  const [invitation, setInvitation] = useState(invitationFromLocation);
  const signIn = (value: string | null) => {
    storeToken(value);
    setToken(value);
  };
  const invitationDone = () => {
    window.history.replaceState(null, '', window.location.pathname);
    setInvitation(null);
  };

  return (
    <div className="shell">
      <header className="shell__header">
        <div className="brand">
          <span className="brand__mark" aria-hidden="true">
            H
          </span>
          <div>
            <p className="brand__name">HOS</p>
            <p className="brand__tagline">Hotel operating system by Leptron</p>
          </div>
        </div>
        <div className="header__actions">
          <ApiStatus baseUrl={apiBaseUrl} />
          {token !== null && (
            <button type="button" className="secondary" onClick={() => signIn(null)}>
              Sign out
            </button>
          )}
        </div>
      </header>

      <main className="shell__main">
        {token === null ? (
          <SignIn onToken={signIn} />
        ) : invitation !== null ? (
          <AcceptInvitation
            baseUrl={apiBaseUrl}
            token={token}
            organizationId={invitation.organizationId}
            invitation={invitation.token}
            onDone={invitationDone}
          />
        ) : (
          <Workspace baseUrl={apiBaseUrl} token={token} />
        )}
      </main>

      <footer className="shell__footer">
        <span>© Leptron</span>
      </footer>
    </div>
  );
}
