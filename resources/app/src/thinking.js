import {host} from '../.compat-04/host.js'; import * as implementation from "<工作目录>/data-v05/extension-cache/<缓存目录>/app/bundled/compat-04/host-modules.js";
host().use('src/thinking.js');
export function resolveThinkingRequest(api,context){return implementation.resolveThinkingRequest(api,context,host().dialect());}
export function buildThinkingParams(options){return implementation.buildThinkingParams(options,host().dialect());}
export function stripThinkingParams(body){return implementation.stripThinkingParams(body,host().dialect());}