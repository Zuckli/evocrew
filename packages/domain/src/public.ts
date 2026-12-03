const SECRET_KEY=/(?:^|_)(?:authorization|cookie|password|secret|token|api[_-]?key|private[_-]?key|credential)(?:$|_)/i;
const PRIVATE_KEY=/(?:content|prompt|messages|reasoning|thinking|chain_of_thought|cot)/i;
const SECRET_VALUE=/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const HOME_PATH=/(?:^|[\s"'(=:])((?:\/Users|\/home|\/root|\/private|\/var|\/tmp|\/opt|\/workspace|\/app)\/[^\s"')]+)/g;
const MAX_STRING=500;

/** Remove credentials and host-local absolute paths from any value exposed through the public event stream. */
export function redactPublicString(value:string,max=MAX_STRING):string {
 const redacted=value.replace(SECRET_VALUE,'[redacted]').replace(HOME_PATH,(_match,path:string)=>{
  const parts=path.split('/').filter(Boolean);const name=parts.at(-1)??'path';
  return `[path]/${name.replace(/[^A-Za-z0-9._-]/g,'_')}`;
 });
 return redacted.length<=max?redacted:`${redacted.slice(0,Math.max(0,max-12))}…[truncated]`;
}
/** Replace prompt/model-reasoning fields and recursively redact event payloads. */
export function redactPublicValue(value:unknown):unknown {
 if(typeof value==='string')return redactPublicString(value);
 if(Array.isArray(value))return value.map(redactPublicValue);
 if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value as Record<string,unknown>).flatMap(([key,item])=>PRIVATE_KEY.test(key)?[[key,'[redacted]']]:SECRET_KEY.test(key)?[[key,'[redacted]']]:[[key,redactPublicValue(item)]]));
 return value;
}
export function publicEventData(data:unknown):Record<string,unknown> {
 const redacted=redactPublicValue(data);return redacted&&typeof redacted==='object'&&!Array.isArray(redacted)?redacted as Record<string,unknown>:{value:redacted};
}
/** Short, non-sensitive text for an event row in a public projection. */
export function publicSummary(kind:string,data:Record<string,unknown>):string {
 const parts=[kind];
 for(const key of ['action','tool','status','outcome','reason_code','phase','asset_id','effect_id','decision']) {
  const value=data[key];if(typeof value==='string'&&value)parts.push(`${key}=${redactPublicString(value,80)}`);
 }
 return parts.join(' ');
}