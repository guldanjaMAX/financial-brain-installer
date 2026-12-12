// Machine-JSON protocol fixture; no native scheduler, formats, or endpoints.
import { register } from 'node:module';
register(`data:text/javascript,${encodeURIComponent(`
export async function load(url, context, next) {
  const result = await next(url, context);
  if (url.endsWith('/brain.mjs')) return { ...result, source: String(result.source) + ${JSON.stringify(`
const __chosenCommand = cmdChosenFolders;
const __chosenFixture = JSON.parse(readFileSync(process.env.CHOSEN_CLI_FIXTURE, 'utf8'));
cmdChosenFolders = argv => __chosenCommand(argv, {
  platform: 'darwin', home: __chosenFixture.home,
  ingest: { walk() {
    console.log('private-output-sentinel');
    return { files: [], skipped: [], complete: true, bounded: false, scannedEntries: 0 };
  } },
  withLifecycle: (_input, action) => action({ assertOwned() {} }),
  wait: async () => {},
  daily: async action => {
    console.log('private-output-sentinel');
    return { plan: {}, schedule: { installed: action !== 'off', enabled: action !== 'off',
      plan_matches_registered_definition: true, registered_node_usable: true, registered_runner_usable: true } };
  },
});
`)} };
  return result;
}
`)}`);
