import { resolve } from 'node:path';
import { planeConfig, PlaneHttpClient } from '../packages/adapters/src/plane-http.js';
import { probePlane, savePlaneCapability } from '../packages/adapters/src/plane-probe.js';
try {
 const report=await probePlane(new PlaneHttpClient(await planeConfig()),{
  ...(process.env.PLANE_PROBE_PROJECT_ID?{existingProjectId:process.env.PLANE_PROBE_PROJECT_ID}:{}),
  ...(process.env.PLANE_PROBE_PROJECT_PREFIX?{projectNamePrefix:process.env.PLANE_PROBE_PROJECT_PREFIX}:{}),
  rateLimitProbe:process.env.PLANE_PROBE_429==='1',
 });
 const file=await savePlaneCapability(report,resolve(process.env.PLANE_DATA_DIR??'.data/plane'));
 console.log(JSON.stringify({...report,capability_file:file},null,2));
 const required=['projects_list','projects_create','project_read','issues_list','issues_create','issue_read','states_list','comments_list','comments_create'];
 if(required.some(name=>!report.observations.find(o=>o.capability===name)?.available))process.exitCode=1;
 if(report.probe_project_created&&report.cleanup.status!=='deleted')process.exitCode=1;
} catch(error) {
 // Configuration errors are known static messages. Never print a transport error or response body.
 const allowed=['PLANE_BASE_URL and PLANE_WORKSPACE_SLUG are required','invalid PLANE_BASE_URL','invalid PLANE_WORKSPACE_SLUG','PLANE_API_KEY or PLANE_API_KEY_FILE is required'];
 console.error(JSON.stringify({error:error instanceof Error&&allowed.includes(error.message)?error.message:'plane_probe_failed'}));process.exitCode=1;
}