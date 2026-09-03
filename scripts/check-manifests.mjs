import { readFile } from 'node:fs/promises';
import { parseAllDocuments } from 'yaml';
const paths=['compose.yaml','deploy/k8s/namespace.yaml','deploy/k8s/config.yaml','deploy/k8s/workloads.yaml','deploy/k8s/network.yaml'];
let count=0;
for(const path of paths){for(const document of parseAllDocuments(await readFile(path,'utf8'))){if(document.errors.length)throw document.errors[0];const value=document.toJS();if(path.startsWith('deploy/k8s/')&&(!value.kind||!value.apiVersion))throw new Error('missing Kubernetes envelope');count++;}}
console.log(`${paths.length} YAML files parsed; ${count} documents valid. No cluster operations performed.`);
