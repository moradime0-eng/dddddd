const mongoose = require('mongoose');
async function run() {
  await mongoose.connect('mongodb://127.0.0.1:27017/nikpal');

  const gw = mongoose.model('Gateway', new mongoose.Schema({}, { strict: false }));
  const term = mongoose.model('GatewayTerminal', new mongoose.Schema({}, { strict: false }));

  const gateways = await gw.find({ deletedAt: { $exists: false } })
    .select('code displayName providerCode routingStrategy status environment')
    .lean();

  console.log('\n=== GATEWAYS ===');
  for (const g of gateways) {
    console.log(`\n${g.code} | ${g.displayName} | provider: ${g.providerCode} | strategy: ${g.routingStrategy} | status: ${g.status} | env: ${g.environment}`);

    const terminals = await term.find({ gatewayId: String(g._id), deletedAt: { $exists: false } })
      .select('terminalId terminalName status priority weight successRate responseTime psp')
      .lean();

    if (terminals.length === 0) {
      console.log('  (no terminals)');
    } else {
      for (const t of terminals) {
        console.log(`  -> ${t.terminalName || t.terminalId} | status: ${t.status} | priority: ${t.priority} | weight: ${t.weight} | successRate: ${t.successRate} | psp: ${t.psp}`);
      }
    }
  }

  await mongoose.disconnect();
}
run().catch(console.error);