import { ANYSEARCH_EXTENSION_SPEC } from '../../packages/role-extensions/src/anysearch.js';

/**
 * Minimal Pi CLI extension wrapper for DeepResearch Bench Arm B (`pi-single`),
 * exposing the exact same `anysearch` tool and `~/.pi/agent/web-search.json`
 * configuration used by Arm A (`fanout`) Workers.
 */
export default ANYSEARCH_EXTENSION_SPEC.build(
  {
    role: 'workitem_execution',
    instance_id: 'drb-pi-single',
    tenant: 'bench',
    project_id: 'bench',
    member_id: 'pi-single',
  } as never,
  {},
);
