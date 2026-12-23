import type { IEmailProvider } from '@ai-sedlacek/shared';
import { ConsoleEmailProvider } from './console-email';

let cached: IEmailProvider | null = null;

export async function getEmailProvider(): Promise<IEmailProvider> {
  if (cached) return cached;
  if (process.env['RESEND_API_KEY']) {
    const { ResendEmailProvider } = await import('./resend-email');
    cached = new ResendEmailProvider();
  } else {
    // Konzolový provider vypisuje ověřovací a resetovací odkazy do logu –
    // v produkci by e-maily tiše neodcházely a platné tokeny končily v PM2 logu.
    if (process.env['NODE_ENV'] === 'production') {
      throw new Error('RESEND_API_KEY is not set – e-maily nelze v produkci odesílat');
    }
    cached = new ConsoleEmailProvider();
  }
  return cached;
}
