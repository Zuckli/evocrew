import { timingSafeEqual } from 'node:crypto';
import type { Actor } from '@harness/contracts';
export interface Authenticator { authenticate(token:string):Promise<Actor|null> }
export class StaticTokenAuthenticator implements Authenticator {
 constructor(private readonly entries:Readonly<Record<string,Actor>>) {}
 async authenticate(token:string):Promise<Actor|null> {
  if(!token)return null;const supplied=Buffer.from(token);
  for(const [key,actor] of Object.entries(this.entries)){const expected=Buffer.from(key);if(supplied.length===expected.length&&timingSafeEqual(supplied,expected))return structuredClone(actor);}
  return null;
 }
}
