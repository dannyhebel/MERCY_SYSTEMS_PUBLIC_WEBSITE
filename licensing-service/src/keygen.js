'use strict';
/** Minimal Keygen JSON:API client (zero dependencies, uses global fetch). */

class KeygenError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'KeygenError';
    this.status = status;
    this.body = body;
  }
}

/** Keygen returns metadata keys camelCased (stripe_session_id -> stripeSessionId); map them back. */
function decamelMetadata(meta) {
  const out = {};
  for (const [k, v] of Object.entries(meta || {})) out[k.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())] = v;
  return out;
}

function normalize(data) {
  if (!data) return null;
  const a = data.attributes || {};
  return {
    id: data.id,
    key: a.key,
    name: a.name || null,
    status: a.status || null,
    expiry: a.expiry || null,
    suspended: !!a.suspended,
    metadata: decamelMetadata(a.metadata),
    policyId: data.relationships && data.relationships.policy && data.relationships.policy.data
      ? data.relationships.policy.data.id : null,
  };
}

function createKeygenClient({ apiUrl, accountId, adminToken, apiVersion = '1.8', fetchImpl = (...a) => globalThis.fetch(...a) }) {
  const base = `${apiUrl.replace(/\/+$/, '')}/v1/accounts/${encodeURIComponent(accountId)}`;

  async function request(method, pathAndQuery, body) {
    const res = await fetchImpl(`${base}${pathAndQuery}`, {
      method,
      headers: {
        'Content-Type': 'application/vnd.api+json',
        Accept: 'application/vnd.api+json',
        Authorization: `Bearer ${adminToken}`,
        'Keygen-Version': apiVersion,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 204) return null;
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (!res.ok) {
      const detail = json && json.errors ? json.errors.map((e) => e.detail || e.title).join('; ') : '';
      throw new KeygenError(`Keygen ${method} ${pathAndQuery.split('?')[0]} failed: ${res.status} ${detail}`, res.status, json);
    }
    return json;
  }

  return {
    async createLicense({ policyId, name, metadata = {}, maxMachines = 1 }) {
      const json = await request('POST', '/licenses', {
        data: {
          type: 'licenses',
          attributes: { name, maxMachines, metadata },
          relationships: { policy: { data: { type: 'policies', id: policyId } } },
        },
      });
      return normalize(json.data);
    },
    async findLicensesByMetadata(meta) {
      const qs = Object.entries(meta)
        .map(([k, v]) => `metadata[${encodeURIComponent(k)}]=${encodeURIComponent(v)}`)
        .join('&');
      const json = await request('GET', `/licenses?limit=100&${qs}`);
      return (json.data || []).map(normalize);
    },
    async getLicense(id) {
      try {
        const json = await request('GET', `/licenses/${encodeURIComponent(id)}`);
        return normalize(json && json.data);
      } catch (e) {
        if (e.status === 404) return null;
        throw e;
      }
    },
    async updateMetadata(id, metadata) {
      const json = await request('PATCH', `/licenses/${encodeURIComponent(id)}`, {
        data: { type: 'licenses', attributes: { metadata } },
      });
      return normalize(json.data);
    },
    async renew(id) {
      const json = await request('POST', `/licenses/${encodeURIComponent(id)}/actions/renew`);
      return normalize(json.data);
    },
    async suspend(id) {
      try {
        const json = await request('POST', `/licenses/${encodeURIComponent(id)}/actions/suspend`);
        return normalize(json.data);
      } catch (e) {
        if (e.status === 422) return this.getLicense(id); // already suspended
        throw e;
      }
    },
    async reinstate(id) {
      try {
        const json = await request('POST', `/licenses/${encodeURIComponent(id)}/actions/reinstate`);
        return normalize(json.data);
      } catch (e) {
        if (e.status === 422) return this.getLicense(id);
        throw e;
      }
    },
    async deleteLicense(id) {
      try {
        await request('DELETE', `/licenses/${encodeURIComponent(id)}`);
      } catch (e) {
        if (e.status === 404) return;
        throw e;
      }
    },
  };
}

module.exports = { createKeygenClient, KeygenError, decamelMetadata };
