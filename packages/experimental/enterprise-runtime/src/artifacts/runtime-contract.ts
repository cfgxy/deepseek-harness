import type { ArtifactCapabilities } from './types.ts'

export const GROW_RUNTIME_SCRIPT = `
(function(window) {
  'use strict';

  var env = window.__GROW_ENV__ || {};
  var artifactId = env.artifactId || '';
  var version = env.version || 1;
  var capabilities = env.capabilities || {};

  function callHost(channel, payload) {
    return new Promise(function(resolve, reject) {
      if (typeof window.parent !== 'undefined' && window.parent !== window) {
        var callId = 'call_' + Math.random().toString(36).substring(2, 11);
        function onMessage(event) {
          if (event.data && event.data.callId === callId) {
            window.removeEventListener('message', onMessage);
            if (event.data.error) {
              reject(new Error(event.data.error));
            } else {
              resolve(event.data.result);
            }
          }
        }
        window.addEventListener('message', onMessage);
        window.parent.postMessage({
          type: 'grow:request',
          callId: callId,
          channel: channel,
          artifactId: artifactId,
          version: version,
          payload: payload
        }, '*');
      } else {
        // Direct / local simulation fallback
        reject(new Error('artifacts: host runtime communication channel is not available'));
      }
    });
  }

  var storageCapability = {
    get: function(key) {
      try {
        var raw = localStorage.getItem('grow:' + artifactId + ':' + key);
        return raw ? JSON.parse(raw) : null;
      } catch (e) {
        return null;
      }
    },
    set: function(key, value) {
      try {
        localStorage.setItem('grow:' + artifactId + ':' + key, JSON.stringify(value));
      } catch (e) {
        console.warn('grow: storage set failed', e);
      }
    },
    remove: function(key) {
      try {
        localStorage.removeItem('grow:' + artifactId + ':' + key);
      } catch (e) {}
    },
    list: function() {
      var result = {};
      var prefix = 'grow:' + artifactId + ':';
      try {
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          if (k && k.indexOf(prefix) === 0) {
            var subKey = k.substring(prefix.length);
            result[subKey] = JSON.parse(localStorage.getItem(k));
          }
        }
      } catch (e) {}
      return result;
    }
  };

  var datasourceCapability = {
    listSources: function() {
      return callHost('datasource:list', {});
    },
    inspect: function(sourceId) {
      return callHost('datasource:inspect', { sourceId: sourceId });
    },
    query: function(sourceId, sql, options) {
      options = options || {};
      return callHost('datasource:query', {
        sourceId: sourceId,
        operation: 'sql.query',
        input: { sql: sql },
        maxRows: options.maxRows,
        maxBytes: options.maxBytes
      });
    },
    read: function(sourceId, options) {
      options = options || {};
      return callHost('datasource:read', {
        sourceId: sourceId,
        operation: options.operation || 'object.read',
        input: options.input || {},
        maxRows: options.maxRows,
        maxBytes: options.maxBytes
      });
    }
  };

  var sampleCapability = {
    generate: function(prompt, options) {
      options = options || {};
      return callHost('sample:generate', { prompt: prompt, options: options });
    }
  };

  window.grow = {
    artifactId: artifactId,
    version: version,
    capabilities: capabilities,
    use: function(name) {
      if (name === 'datasource') {
        if (!capabilities.datasource) {
          throw new Error('grow: datasource capability is not enabled for this artifact');
        }
        return datasourceCapability;
      }
      if (name === 'storage') {
        return storageCapability;
      }
      if (name === 'sample') {
        if (!capabilities.sample) {
          throw new Error('grow: sample capability is not enabled for this artifact');
        }
        return sampleCapability;
      }
      throw new Error('grow: unknown capability "' + name + '"');
    },
    publish: function(options) {
      return callHost('artifact:publish', options || {});
    }
  };
})(typeof window !== 'undefined' ? window : this);
`.trim()

export interface WrapHtmlOptions {
  artifactId: string
  version: number
  title?: string | undefined
  capabilities?: ArtifactCapabilities | undefined
  customScript?: string | undefined
}

export function wrapHtmlWithGrow(html: string, options: WrapHtmlOptions): string {
  const envPayload = JSON.stringify({
    artifactId: options.artifactId,
    version: options.version,
    capabilities: options.capabilities || {},
  })

  const injection = `
<!-- BEGIN GROW ARTIFACT RUNTIME -->
<script>
window.__GROW_ENV__ = ${envPayload};
${GROW_RUNTIME_SCRIPT}
</script>
${options.customScript ? `<script>${options.customScript}</script>` : ''}
<!-- END GROW ARTIFACT RUNTIME -->
`

  if (html.includes('<head>')) {
    return html.replace('<head>', `<head>\n${injection}`)
  }
  if (html.includes('<html>')) {
    return html.replace('<html>', `<html>\n<head>${injection}</head>`)
  }
  return `<head>${injection}</head>\n${html}`
}
