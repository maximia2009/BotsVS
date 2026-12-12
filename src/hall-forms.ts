import { createHmac, timingSafeEqual } from 'node:crypto';
import { HALL_RULES, type Hall } from './hall';
import { id, secret } from './store-core';

export const HALL_FORM_MS = 10 * 60_000;

/** Stateless tickets on GET; durable consumption is part of the POST transaction. */
export class HallForms {
  private readonly key: string;
  constructor(hall: Hall, private now: () => number) {
    this.key = hall.formKey(secret);
  }
  private signature(payload: string, csrf: string, agentId: string | null) {
    return createHmac('sha256', this.key).update(JSON.stringify([HALL_RULES, payload, csrf, agentId])).digest('base64url');
  }
  // A guest ticket is a nonce, not a CSRF proof. Issuance uses the stable browser proof;
  // native retries can recover an exact receipt using the ordinary CSRF cookie.
  issueRegistration() { return this.issue('guest-registration', null, null); }
  readRegistration(ticket: string) { return this.read(ticket, 'guest-registration', null); }
  issue(csrf: string, agentId: string | null, previous: string | null) {
    const payload = `${id()}.${this.now() + HALL_FORM_MS}.${previous ?? ''}`;
    return `${payload}.${this.signature(payload, csrf, agentId)}`;
  }
  read(ticket: string, csrf: string, agentId: string | null) {
    const parts = ticket.split('.');
    if (parts.length !== 4 || !/^[\da-f-]{36}$/.test(parts[0]) || !/^\d{1,16}$/.test(parts[1]) || !/^[\w:-]{0,64}$/.test(parts[2]) || !/^[\w-]{43}$/.test(parts[3])) return null;
    const [id, expires, previous, sig] = parts;
    if (!timingSafeEqual(Buffer.from(sig), Buffer.from(this.signature(parts.slice(0, 3).join('.'), csrf, agentId)))) return null;
    return { id, expires: Number(expires), previous: previous || null };
  }
}
