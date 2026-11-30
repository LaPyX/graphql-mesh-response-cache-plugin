const test = require('node:test');
const assert = require('node:assert/strict');
const { parse } = require('graphql');
const useResponseCache = require('../dist/cjs/index.js').default;
const { generateKey } = require('../dist/cjs/utils.js');

test('executor remains bounded when another plugin wraps it repeatedly', async () => {
    const plugin = useResponseCache({ enabled: true, caches: [] });
    const schema = { executor: async () => ({ data: { ok: true } }) };
    let wrapperCalls = 0;
    for (let i = 0; i < 12000; i++) {
        const previous = schema.executor;
        schema.executor = request => { wrapperCalls++; return previous(request); };
        plugin.onDelegate({ schema, info: {}, context: { cache: {} }, sourceName: 'S', typeName: 'Query', fieldName: 'f' });
    }
    assert.deepEqual(await schema.executor({}), { data: { ok: true } });
    assert.ok(wrapperCalls <= 2, `executor chain grew to ${wrapperCalls} wrappers`);
});

test('rejects an empty interpolated cache key', () => {
    assert.throws(() => generateKey('{args.input.id}', { sourceName: 'S', typeName: 'Query', fieldName: 'f' },
        { args: { input: {} }, context: {} }, { document: parse('{ f }') }), /non-empty string/);
});
