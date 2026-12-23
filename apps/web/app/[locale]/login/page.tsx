import { Suspense } from 'react';
import { enabledOAuthProviders } from '@/lib/oauth-providers';
import LoginForm from './LoginForm';

// Zapnuté poskytovatele určuje prostředí běžícího serveru, ne buildu – stránka
// se proto nesmí předrenderovat (build klíče OAuth nemá a tlačítko by zmizelo).
export const dynamic = 'force-dynamic';

export default function LoginPage(): React.JSX.Element {
  return (
    <Suspense>
      <LoginForm oauthProviders={enabledOAuthProviders()} />
    </Suspense>
  );
}
