import { kurpirktAdapter } from './kurpirkt.js';
import { salidziniAdapter } from './salidzini.js';

const ADAPTERS = [salidziniAdapter, kurpirktAdapter];

export function detectAdapter(hostname = window.location.hostname) {
  const matched = ADAPTERS.find((a) => a.matchesHost(hostname));
  if (matched) return matched;
  // Local test harness support (localhost / 127.0.0.1 only)
  if (hostname === '127.0.0.1' || hostname === 'localhost') {
    const testSite = document?.documentElement?.getAttribute?.('data-lvpp-test-site');
    if (testSite) return ADAPTERS.find((a) => a.id === testSite) || null;
  }
  return null;
}

export { salidziniAdapter, kurpirktAdapter };
