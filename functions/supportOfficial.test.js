'use strict';

const assert = require('assert');
const { isAiChannel, CHANNEL } = require('./supportOfficial');

assert.strictEqual(CHANNEL.AI, 'ai');
assert.strictEqual(CHANNEL.OFFICIAL, 'official');
assert.strictEqual(isAiChannel({ channel: 'ai' }), true);
assert.strictEqual(isAiChannel({ channel: 'official' }), false);
assert.strictEqual(isAiChannel({ conversationMode: 'waiting_human' }), false);
assert.strictEqual(isAiChannel({ conversationMode: 'ai' }), true);
assert.strictEqual(isAiChannel({ conversationMode: 'human' }), false);
console.log('supportOfficial.test.js OK');
