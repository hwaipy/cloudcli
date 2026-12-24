import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import TOML from '@iarna/toml';

import { CodexAppServerConnection } from '@/modules/providers/list/codex/codex-app-server-connection.provider.js';
import { resolveCodexLauncher } from '@/modules/providers/list/codex/codex-app-server.client.js';
import type { IProviderModels } from '@/shared/interfaces.js';
import type {
  ProviderCurrentActiveModel,
  ProviderModelOption,
  ProviderModelsDefinition,
} from '@/shared/types.js';
import {
  buildDefaultProviderCurrentActiveModel,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';

/** Curated Codex catalog shipped as immutable CloudCLI defaults. */
export const CODEX_PREDEFINED_MODELS: ProviderModelsDefinition = {
  OPTIONS: [
    {
      value: 'gpt-6-astra',
      label: 'GPT-6 Astra',
      description: 'Our most capable model for complex, demanding work.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6-sol',
      label: 'GPT-6 Sol',
      description: 'Workhorse model for coding and everyday work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-6-luna',
      label: 'GPT-6 Luna',
      description: 'Fast and affordable model for easier tasks.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
    {
      value: 'gpt-5.6-sol',
      label: 'GPT-5.6 Sol',
      description: 'Latest frontier agentic coding model.',
      effort: {
        default: 'low',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-terra',
      label: 'GPT-5.6 Terra',
      description: 'Balanced agentic coding model for everyday work.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
          { value: 'ultra' },
        ],
      },
    },
    {
      value: 'gpt-5.6-luna',
      label: 'GPT-5.6 Luna',
      description: 'Fast and affordable agentic coding model.',
      effort: {
        default: 'medium',
        values: [
          { value: 'low' },
          { value: 'medium' },
          { value: 'high' },
          { value: 'xhigh' },
          { value: 'max' },
        ],
      },
    },
  ],
  DEFAULT: 'gpt-6-luna',
};

const CODEX_HOME_PATH = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
const CODEX_CONFIG_PATH = path.join(CODEX_HOME_PATH, 'config.toml');
const CACHE_TTL_MS = 60_000;
const RETRY_DELAY_MS = 5_000;
const DISCOVERY_TIMEOUT_MS = 12_000;

/** Query the very launcher used by this backend's Codex runtime. No thread or
 * turn is created. The shared models_cache.json is deliberately not consulted. */
async function discoverNativeModels(): Promise<unknown> {
  const connection = new CodexAppServerConnection();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const data: unknown[] = [];
        let cursor: string | null = null;
        const visited = new Set<string>();
        for (let page = 0; page < 20; page++) {
          const result = readObjectRecord(await connection.call('model/list', { cursor, limit: 100, includeHidden: false }));
          if (!Array.isArray(result?.data)) throw new Error('Invalid native model catalog');
          data.push(...result.data);
          cursor = readOptionalString(result.nextCursor) ?? null;
          if (!cursor) return { data };
          if (visited.has(cursor)) throw new Error('Repeated native model cursor');
          visited.add(cursor);
        }
        throw new Error('Native model catalog pagination exceeded limit');
      })(),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error('Native model discovery timed out')), DISCOVERY_TIMEOUT_MS); }),
    ]);
  } finally {
    clearTimeout(timer);
    connection.close();
  }
}

/** Runtime package/config/auth changes invalidate only this backend's memoized
 * catalog; another CLI rewriting its disk cache cannot alter the choices. */
async function runtimeFingerprint(configPath: string): Promise<string> {
  const launcher = resolveCodexLauncher();
  const files = [launcher, path.join(path.dirname(launcher), '..', 'package.json'), configPath, path.join(path.dirname(configPath), 'auth.json')];
  const stamps = await Promise.all(files.map(async file => {
    const info = await stat(file).catch(() => null);
    return info ? [file, info.ino, info.size, info.mtimeMs] : [file, null];
  }));
  return JSON.stringify(stamps);
}

function nativeCatalog(raw: unknown): ProviderModelsDefinition {
  const response = readObjectRecord(raw);
  if (!Array.isArray(response?.data)) throw new Error('Invalid native model catalog');
  const options: ProviderModelOption[] = [];
  const seen = new Set<string>();
  let preferred: string | undefined;
  for (const value of response.data) {
    const model = readObjectRecord(value);
    const id = readOptionalString(model?.model) ?? readOptionalString(model?.id);
    if (!model || !id || model.hidden === true || seen.has(id)) continue;
    seen.add(id);
    const values = Array.isArray(model.supportedReasoningEfforts)
      ? [...new Set(model.supportedReasoningEfforts.map(level => readOptionalString(readObjectRecord(level)?.reasoningEffort)).filter((level): level is string => Boolean(level)))] : [];
    const defaultEffort = readOptionalString(model.defaultReasoningEffort);
    options.push({value:id,label:readOptionalString(model.displayName)||id,
      ...(readOptionalString(model.description)?{description:readOptionalString(model.description)}:{}),
      ...(values.length?{effort:{default:defaultEffort&&values.includes(defaultEffort)?defaultEffort:values[0],values:values.map(value=>({value}))}}:{}),
    });
    if(model.isDefault===true)preferred=id;
  }
  return {OPTIONS:options,DEFAULT:preferred??options[0]?.value??''};
}

type ModelDiscoveryOptions = {
  loadModels?: () => Promise<unknown>;
  fingerprint?: () => Promise<string>;
  now?: () => number;
  configPath?: string;
};

/** Provider registry and title generator use this backend's live CLI catalog,
 * with bounded request coalescing. Never advertise a foreign/shared disk list. */
export class CodexProviderModels implements IProviderModels {
  private cached?: {key:string;at:number;models:ProviderModelsDefinition};
  private pending?: {key:string;promise:Promise<ProviderModelsDefinition>};
  private failed?: {key:string;at:number};
  constructor(private readonly options: ModelDiscoveryOptions = {}) {}

  async getSupportedModels(): Promise<ProviderModelsDefinition> {
    const configPath=this.options.configPath??CODEX_CONFIG_PATH;
    const identity=this.options.fingerprint??(()=>runtimeFingerprint(configPath));
    const key=await identity().catch(()=>'unavailable');
    const now=this.options.now??Date.now;
    if(this.cached?.key===key&&now()-this.cached.at<CACHE_TTL_MS)return this.cached.models;
    if(this.pending?.key===key)return this.pending.promise;
    const fallback=()=>this.cached?.key===key?this.cached.models:{OPTIONS:[],DEFAULT:''};
    if(this.failed?.key===key&&now()-this.failed.at<RETRY_DELAY_MS)return fallback();
    const promise=(async()=>{
      try {
        const models=nativeCatalog(await (this.options.loadModels??discoverNativeModels)());
        if(await identity().catch(()=>'unavailable')!==key)return this.getSupportedModels();
        const parsed=readObjectRecord(TOML.parse(await readFile(configPath,'utf8').catch(()=>'')));
        const configured=readOptionalString(parsed?.model);
        const provider=readOptionalString(parsed?.model_provider)??'openai';
        const providerConfig=readObjectRecord(readObjectRecord(parsed?.model_providers)?.[provider]);
        // Custom API providers can return an empty native discovery list. Keep
        // their explicitly configured model usable, without importing another
        // account's OpenAI catalog or inventing a static list of available IDs.
        if(!models.OPTIONS.length&&configured&&(provider!=='openai'||providerConfig?.base_url)) {
          models.OPTIONS=[{value:configured,label:configured}];models.DEFAULT=configured;
        }else if(configured&&models.OPTIONS.some(row=>row.value===configured))models.DEFAULT=configured;
        this.cached={key,at:now(),models};this.failed=undefined;
        return models;
      }catch{
        this.failed={key,at:now()};return fallback();
      }
    })();
    this.pending={key,promise};
    try{return await promise;}finally{if(this.pending?.promise===promise)this.pending=undefined;}
  }

  async getCurrentActiveModel(): Promise<ProviderCurrentActiveModel> {
    try {
      const raw=await readFile(this.options.configPath??CODEX_CONFIG_PATH,'utf8');
      const model=readOptionalString(readObjectRecord(TOML.parse(raw))?.model);
      if(model)return {model};
    }catch{ /* Missing config falls through to this CLI's discovered default. */ }
    return buildDefaultProviderCurrentActiveModel(await this.getSupportedModels());
  }
}
