/**
 * Print, per device, the product codes the SDK has to choose from, to see why a unit gets no settings-bundle
 * members: the record's model and `device_new_pn`, the code the things service names for the serial, and
 * whether a description was loaded. Uses the memory probe's saved session (.memory-probe/session.json).
 *
 *   EUFY_EMAIL=… EUFY_PASSWORD=… EUFY_COUNTRY=NL node tools/product-codes.mjs
 */
const { EUFY_EMAIL: email, EUFY_PASSWORD: password, EUFY_COUNTRY: countryCode = 'NL' } = process.env;
if (!email || !password) throw new Error('set EUFY_EMAIL and EUFY_PASSWORD');
const sdk = await import(process.env.EUFY_SDK ?? '@mega-yfue/eufy-sdk');
const eufy = new sdk.EufyMega({
  email,
  password,
  countryCode,
  autoRealtime: false,
  store: new sdk.FileSessionStore('.memory-probe/session.json'),
});
eufy.on('error', () => {});
const login = await eufy.login();
if (login.status !== sdk.LoginStatus.Ok) throw new Error(`login needs ${login.status}: run tools/memory-probe.mjs once first`);
for (const d of await eufy.getDevices()) {
  const pn = await eufy.mega.getPnBySn(d.sn).catch((e) => `error: ${e.message}`);
  const things = eufy.registry.thingsOf(d.sn);
  console.log(
    [
      d.name,
      `model=${d.model}`,
      `device_new_pn=${d.raw?.device_new_pn ?? '-'}`,
      `pn_by_sn=${pn || '-'}`,
      `description=${things ? `${things.productCode} (${Object.keys(things.properties).length} properties)` : 'none'}`,
    ].join(' | '),
  );
}
process.exit(0);
