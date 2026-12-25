/**
 * Pure Cloud Asset Inventory logic — parsing, grouping, console links, error
 * classification. No VS Code, no child processes; covered by node:test.
 */

export interface Asset {
  assetType: string; // e.g. run.googleapis.com/Service
  service: string; // run.googleapis.com
  type: string; // Service
  displayName: string;
  name: string; // //run.googleapis.com/projects/p/locations/l/services/s
  location?: string;
  createTime?: string;
  state?: string;
  description?: string;
}

export interface TypeGroup {
  type: string;
  assets: Asset[];
}

export interface ServiceGroup {
  service: string;
  label: string;
  count: number;
  types: TypeGroup[];
}

const FRIENDLY: Record<string, string> = {
  'run.googleapis.com': 'Cloud Run',
  'storage.googleapis.com': 'Cloud Storage',
  'firestore.googleapis.com': 'Firestore',
  'cloudtasks.googleapis.com': 'Cloud Tasks',
  'cloudscheduler.googleapis.com': 'Cloud Scheduler',
  'artifactregistry.googleapis.com': 'Artifact Registry',
  'secretmanager.googleapis.com': 'Secret Manager',
  'bigquery.googleapis.com': 'BigQuery',
  'pubsub.googleapis.com': 'Pub/Sub',
  'iam.googleapis.com': 'IAM',
  'compute.googleapis.com': 'Compute Engine',
  'logging.googleapis.com': 'Cloud Logging',
  'monitoring.googleapis.com': 'Cloud Monitoring',
  'cloudfunctions.googleapis.com': 'Cloud Functions',
  'cloudbuild.googleapis.com': 'Cloud Build',
  'serviceusage.googleapis.com': 'Enabled APIs',
  'apikeys.googleapis.com': 'API keys',
  'identitytoolkit.googleapis.com': 'Identity Platform (Firebase Auth)',
  'dataplex.googleapis.com': 'Dataplex',
  'securitycentermanagement.googleapis.com': 'Security Command Center',
  'sqladmin.googleapis.com': 'Cloud SQL',
  'dns.googleapis.com': 'Cloud DNS',
  'cloudkms.googleapis.com': 'Cloud KMS',
  'container.googleapis.com': 'Kubernetes Engine',
  'aiplatform.googleapis.com': 'Vertex AI',
  'notebooks.googleapis.com': 'Vertex AI Workbench',
  'dataform.googleapis.com': 'Dataform',
  'eventarc.googleapis.com': 'Eventarc',
  'workflows.googleapis.com': 'Workflows',
  'cloudresourcemanager.googleapis.com': 'Resource Manager',
  'osconfig.googleapis.com': 'OS Config',
  'vpcaccess.googleapis.com': 'Serverless VPC Access',
  'networkservices.googleapis.com': 'Network Services',
  'servicedirectory.googleapis.com': 'Service Directory',
  'cloudbilling.googleapis.com': 'Billing',
  'firebase.googleapis.com': 'Firebase',
  'firebasehosting.googleapis.com': 'Firebase Hosting',
};

/** Groups that are configuration rather than resources; shown last. */
const TRAILING = new Set(['serviceusage.googleapis.com', 'cloudresourcemanager.googleapis.com']);

export function friendlyService(service: string): string {
  return FRIENDLY[service] ?? service.replace(/\.googleapis\.com$/, '');
}

export function parseAssets(json: string): Asset[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    throw new Error(`gcloud asset search returned non-JSON output: ${String(e)}`);
  }
  if (!Array.isArray(raw)) throw new Error('gcloud asset search: expected a JSON array');
  const out: Asset[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const assetType = typeof r.assetType === 'string' ? r.assetType : '';
    const name = typeof r.name === 'string' ? r.name : '';
    if (!assetType || !name) continue;
    const slash = assetType.indexOf('/');
    const service = slash < 0 ? assetType : assetType.slice(0, slash);
    const type = slash < 0 ? assetType : assetType.slice(slash + 1);
    const displayName =
      (typeof r.displayName === 'string' && r.displayName.trim()) || name.split('/').filter(Boolean).pop() || name;
    out.push({
      assetType,
      service,
      type,
      displayName,
      name,
      location: typeof r.location === 'string' && r.location ? r.location : undefined,
      createTime: typeof r.createTime === 'string' ? r.createTime : undefined,
      state: typeof r.state === 'string' && r.state ? r.state : undefined,
      description: typeof r.description === 'string' && r.description ? r.description : undefined,
    });
  }
  return out;
}

/**
 * Types that Google soft-deletes: a deleted API key stays restorable for 30
 * days, and Cloud Asset Inventory keeps returning it with no state field. Its
 * full resource body (versionedResources, fetched separately because it is
 * large) carries the deleteTime.
 */
export const SOFT_DELETE_TYPES = ['apikeys.googleapis.com/Key'];

/**
 * Full resource names of soft-deleted assets in the output of
 * `gcloud asset search-all-resources --read-mask=name,versionedResources --format=json`.
 */
export function parseDeletedNames(json: string): Set<string> {
  const deleted = new Set<string>();
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return deleted;
  }
  if (!Array.isArray(raw)) return deleted;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as { name?: unknown; versionedResources?: unknown };
    if (typeof r.name !== 'string' || !Array.isArray(r.versionedResources)) continue;
    const isDeleted = r.versionedResources.some((v) => {
      const res = (v as { resource?: { deleteTime?: unknown } } | null)?.resource;
      return typeof res?.deleteTime === 'string' && res.deleteTime !== '';
    });
    if (isDeleted) deleted.add(r.name);
  }
  return deleted;
}

const byName = (a: { displayName: string }, b: { displayName: string }) =>
  a.displayName.localeCompare(b.displayName, undefined, { numeric: true, sensitivity: 'base' });

export function groupAssets(assets: Asset[]): ServiceGroup[] {
  const services = new Map<string, Map<string, Asset[]>>();
  for (const a of assets) {
    let types = services.get(a.service);
    if (!types) services.set(a.service, (types = new Map()));
    let list = types.get(a.type);
    if (!list) types.set(a.type, (list = []));
    list.push(a);
  }
  const groups: ServiceGroup[] = [];
  for (const [service, types] of services) {
    const typeGroups: TypeGroup[] = [...types]
      .map(([type, list]) => ({ type, assets: [...list].sort(byName) }))
      .sort((x, y) => x.type.localeCompare(y.type));
    groups.push({
      service,
      label: friendlyService(service),
      count: typeGroups.reduce((n, t) => n + t.assets.length, 0),
      types: typeGroups,
    });
  }
  groups.sort((x, y) => {
    const tx = TRAILING.has(x.service) ? 1 : 0;
    const ty = TRAILING.has(y.service) ? 1 : 0;
    return tx - ty || x.label.localeCompare(y.label);
  });
  return groups;
}

/** `//run.googleapis.com/projects/P/locations/L/services/S` → {projects:P, locations:L, services:S}. */
export function segments(name: string): Record<string, string> {
  const rest = name.startsWith('//') ? name.slice(name.indexOf('/', 2) + 1) : name;
  const parts = rest.split('/').filter(Boolean);
  const out: Record<string, string> = {};
  for (let i = 0; i + 1 < parts.length; i += 2) out[parts[i]] = parts[i + 1];
  return out;
}

const CONSOLE = 'https://console.cloud.google.com/';

/**
 * Best-effort console deep link. Types we know get their detail page; anything
 * else lands on the project's Asset Inventory dashboard, which is still the
 * right project. Never throws.
 */
export function consoleUrl(a: Asset, project: string): string {
  const s = segments(a.name);
  const e = encodeURIComponent;
  const g = (k: string) => e(s[k] ?? '');
  const q = `?project=${e(project)}`;
  switch (a.assetType) {
    case 'run.googleapis.com/Service':
      return `${CONSOLE}run/detail/${g('locations')}/${g('services')}/metrics${q}`;
    case 'run.googleapis.com/Revision':
      return `${CONSOLE}run/detail/${g('locations')}/${g('services')}/revisions${q}`;
    case 'run.googleapis.com/Job':
      return `${CONSOLE}run/jobs/details/${g('locations')}/${g('jobs')}${q}`;
    case 'storage.googleapis.com/Bucket':
      return `${CONSOLE}storage/browser/${e(a.name.split('/').filter(Boolean).pop() ?? a.displayName)}${q}`;
    case 'firestore.googleapis.com/Database': {
      const db = (s.databases ?? '(default)').replace('(default)', '-default-');
      return `${CONSOLE}firestore/databases/${e(db)}/data/panel${q}`;
    }
    case 'cloudtasks.googleapis.com/Queue':
      return `${CONSOLE}cloudtasks/queue/${g('locations')}/${g('queues')}/tasks${q}`;
    case 'artifactregistry.googleapis.com/Repository':
    case 'artifactregistry.googleapis.com/DockerImage':
      return `${CONSOLE}artifacts/docker/${e(project)}/${g('locations')}/${g('repositories')}${q}`;
    case 'secretmanager.googleapis.com/Secret':
      return `${CONSOLE}security/secret-manager/secret/${g('secrets')}/versions${q}`;
    case 'bigquery.googleapis.com/Dataset':
      return `${CONSOLE}bigquery${q}&p=${e(project)}&d=${g('datasets')}&page=dataset`;
    case 'bigquery.googleapis.com/Table':
      return `${CONSOLE}bigquery${q}&p=${e(project)}&d=${g('datasets')}&t=${g('tables')}&page=table`;
    case 'pubsub.googleapis.com/Topic':
      return `${CONSOLE}cloudpubsub/topic/detail/${g('topics')}${q}`;
    case 'pubsub.googleapis.com/Subscription':
      return `${CONSOLE}cloudpubsub/subscription/detail/${g('subscriptions')}${q}`;
    case 'iam.googleapis.com/ServiceAccount':
      return `${CONSOLE}iam-admin/serviceaccounts${q}`;
    case 'compute.googleapis.com/Instance':
      return `${CONSOLE}compute/instancesDetail/zones/${g('zones')}/instances/${g('instances')}${q}`;
    case 'compute.googleapis.com/Disk':
      return `${CONSOLE}compute/disks${q}`;
    case 'compute.googleapis.com/Network':
      return `${CONSOLE}networking/networks/list${q}`;
    case 'compute.googleapis.com/Firewall':
      return `${CONSOLE}net-security/firewall-manager/firewall-policies/list${q}`;
    case 'compute.googleapis.com/Address':
      return `${CONSOLE}networking/addresses/list${q}`;
    case 'cloudfunctions.googleapis.com/CloudFunction':
    case 'cloudfunctions.googleapis.com/Function':
      return `${CONSOLE}functions/details/${g('locations')}/${g('functions')}${q}`;
    case 'cloudscheduler.googleapis.com/Job':
      return `${CONSOLE}cloudscheduler${q}`;
    case 'serviceusage.googleapis.com/Service':
      return `${CONSOLE}apis/api/${e(s.services ?? a.displayName)}/overview${q}`;
    case 'apikeys.googleapis.com/Key':
      return `${CONSOLE}apis/credentials${q}`;
    case 'sqladmin.googleapis.com/Instance':
      return `${CONSOLE}sql/instances/${g('instances')}/overview${q}`;
    case 'container.googleapis.com/Cluster':
      return `${CONSOLE}kubernetes/clusters/details/${e(s.locations ?? s.zones ?? '')}/${g('clusters')}${q}`;
    case 'dns.googleapis.com/ManagedZone':
      return `${CONSOLE}net-services/dns/zones/${g('managedZones')}/details${q}`;
    case 'cloudkms.googleapis.com/KeyRing':
    case 'cloudkms.googleapis.com/CryptoKey':
      return `${CONSOLE}security/kms${q}`;
    case 'logging.googleapis.com/LogSink':
      return `${CONSOLE}logs/router${q}`;
    case 'logging.googleapis.com/LogBucket':
      return `${CONSOLE}logs/storage${q}`;
    case 'monitoring.googleapis.com/AlertPolicy':
      return `${CONSOLE}monitoring/alerting${q}`;
    case 'cloudbuild.googleapis.com/Build':
      return `${CONSOLE}cloud-build/builds${q}`;
    case 'cloudbuild.googleapis.com/BuildTrigger':
      return `${CONSOLE}cloud-build/triggers${q}`;
    case 'eventarc.googleapis.com/Trigger':
      return `${CONSOLE}eventarc/triggers${q}`;
    case 'workflows.googleapis.com/Workflow':
      return `${CONSOLE}workflows${q}`;
    default:
      return `${CONSOLE}iam-admin/asset-inventory/dashboard${q}`;
  }
}

export type AssetErrorKind = 'api-disabled' | 'permission' | 'not-found' | 'other';

export function classifyError(message: string): AssetErrorKind {
  const m = message.toLowerCase();
  if (m.includes('service_disabled') || m.includes('has not been used in project') || m.includes('not enabled')) {
    return 'api-disabled';
  }
  if (m.includes('permission_denied') || m.includes('does not have permission') || m.includes('403')) return 'permission';
  if (m.includes('not_found') || m.includes('was not found') || m.includes('404')) return 'not-found';
  return 'other';
}
