// Exact reviewed templates over a complete tiny relational envelope. A SQL
// edit needs an explicit adapter review, rather than a successful empty read.
export const SQL_CONTRACTS = new Map([
  // A shared account suffix cannot override two different payment references.
  // Only the number comparison changed. Same six binds, tenant, dates and 5,001-row limit.
  ['65805762ae60a725c7ca858fa18c2faa113762e83a017292c5f19ec63b1a1b72', 'transactions'],
  // Where an old file ends and its linked feed begins, a lone same-day pair is one payment when the name stands whole in both.
  // Same six binds, tenant, dates and 5,001-row cap; the names are read by the two posting IDs of that pair.
  ['a433afac779aa6ca3bbdb2699af024c14ee11425498b6f0109dd3d4949e99164', 'transactions'],
  // Linked file text may wrap the whole feed memo in bank bookkeeping. Same six binds, tenant, dates and 5,001-row cap.
  ['1013e7fd48625068c87283de9ca70782fc7766ca3fb5b8e9bf7afc516eafe082', 'transactions'],
  // Six binds and the same account and date scope. Index the posting IDs and match named pairs outside the hold group.
  ['43a78edccd08948c0924b515b428b726d7ce764d1ecdf42e321f212fde7b5ef5', 'transactions'],
  // Same six binds and row limit. Named payment pairs reserve both ends before a reviewed bank hold.
  ['ab21f7a26f5da0a06a99f9d5fc8144857cc62314b1f06b2353fe34417a6a9413', 'transactions'],
  // Six linked-read binds unchanged. Emit final same-day pairs at the seed of the nearby-day walk.
  ['94e5bf6b5f4716790773b08fe3c67b57e3c42cbbf51ba902cea2a17612f1f24f', 'transactions'],
  // Account inventory with declared, intact OFX statement periods. Same tenant and 201-row limit.
  ['22a0fe0264f5aa519d566ea66e36f384c89147ac7d7e66a5d1edf9fce8fb4560', 'inventory'],
  // C3 control: that same query without the entity label, so a label can be shown to change no figure.
  ['fa15b5d2f666ef8e74585d2bd11c8273f3a4561cfcad2285838cea374fa491b0', 'inventory'],
  // Pair linked postings by direction, same day first. Same tenant, date, amount and row bounds across six binds.
  ['09d13fbb14c1adb96e10508523a1d9d64ab71ac1eb5e1e6cd97b667e87a7b771', 'transactions'],
  // Same six binds and inventory snapshot. Completed postings set aside
  // unreviewed replacements and the smaller linked bank/file group.
  ['c95bd77cdfb2f167ac83da1219f4838aaa8c943c91fc010a355ed679630863ac', 'transactions'],
  ['9643ca43ea96f8336027da63f4e3e32e92d0fea8c4376c856e48bfc5f0b35a8c', 'transactions'],
  // Sure copies in an old file are left out before the owner answers. The same
  // six binds and row limit; the copy proof reads both accounts of a link.
  ['931984f80bcf212cc1a58631b1f52f738b66575b5b794374cb57876e78378395', 'transactions'],
  // One-to-one approved debit allocation retains the same bounded six binds.
  ['a89d01315ea90b36aa8a117efed46e034e6857dcaef3a74e4e373111ad0436c7', 'transactions'],
  // Confirmed spending choices use only the linked feed in its approved interval.
  ['b6f65dd7c09978ab285458008e8eaa2707ce6d06f4fa0729c79afecfb5520fb6', 'transactions'],
  ['eec25afccb581b47c07cd97c60117c4f3818a153d2b7bbd0817dda21e9d26466', 'transactions'],
  // Production money reads scope retained feed rows and account evidence by
  // the stored Plaid Item environment before coverage, pairing and ranking.
  ['66e93448a8cadde14cfd4061acf6880c7acc1dc7e760118b2851655f8563d0d1', 'inventory'],
  ['9f1fb4d2159001c69bf3f45ba615758918339e143a22d4c8893b821f506a8e94', 'inventory'],
  // The shared successful-sync projection preserves tenant, row and bind guards.
  ['a9a48ee38f5ef1951020da3fa1302417ab39e7f3d34c12e7337eefbb05b81b91', 'inventory'],
  // Identical inventory and bind guards with the successful-sync GLOB split
  // into equivalent date/time patterns below D1's native 50-byte limit.
  ['21fd97e021fc0d02e8196aa94e1097a334b279575ec874f7708c51734a2c463d', 'inventory'],
  ['8328dc19b5f327b5c84948d67adb44eb719e4334b4c53a15b7dfdb5d4f18a594', 'transactions'],
  ['fb8ae57d95e8a5a6ee2ab99500a0b3e5afee7fe858b865fdd6b72cdfc14a2bbc', 'transactions'],
  ['2e487189899bcbe144ae57fdcc362a5d8f19690c8e8bd349e5fb6295a3a014cf', 'pending'],
  // The same bounded reads attach optional Plaid evidence by ledger row ID.
  ['745b75882541266963a922e3f5495ad2f2f4900aa9093603a396a18f2dbc6992', 'transactions'],
  ['499c3cbc3d411a3f5e041650c50b29f6d4e671fc712a1724d4f3a35c88524c20', 'transactions'],
  ['04b2101235cd5b83b82a79ab68aca34fad9d23774db5b021657122ff740e4415', 'pending'],
  ['6fdac30ab56f0ca49b16ba4d4511400e3b236666805406c3e275002bdfe06205', 'balances'],
  ['762c4da36c68a00753aee69326a31a91188baec5d43ca8aaf3503aa90fae71c3', 'balances'],
  // The same balance read for bank feeds, without a removed bank. Its three binds, tenant and last day are unchanged.
  ['160cdc64253711023ae634bdec0c914e13316ae906699ea02ffe85fa3e7345c6', 'balances'],
  // Posting identity replaces range-only suppression. These exact completed
  // and pending templates retain tenant, lifecycle, snapshot and bind guards.
  ['dd1e95fb268fb120ee5e691039640756a869465c5e9697a4331ec4763b4028f2', 'transactions'],
  ['bf81b50a3a8f8fb256a29e81259fc035048e21adb737572edeca63dd52f69211', 'pending'],
  ['1290dc8596d53a14dde0c90a98fff3f7e482efa19555c12bca08f79e18c22138', 'transactions'],
  // Gross-history qualification adds a read-only review projection. Keep the
  // exact inventory fingerprint, tenant/bind limits and real SQLite guard.
  ['68f101b15dc053ba1b583d41c143ddc83304fd8c75d47c62e94cd04781c24e26', 'inventory'],
  // Pending observations suppress only a live posted twin with provider linkage
  // in the same tenant and source account. Completed-read bytes are unchanged.
  ['c27e481664b7f00c82d93f2ad6ebb1dee85da861fc18beef01845dba793cdad1', 'pending'],
  // Pure-role disclosure query; existing lifecycle contracts remain authoritative.
  ['691457d16b102fb1d8d99304a957400f783e5d3e95e67820ef41eb9a61ed74fb', 'inventory'],
  // C3 restores only the entity-label projection while retaining merged lifecycle guards.
  ['b2e27b5a4ebd769c59a45bcc725fc16fc1edeae4304344dff97cf56b9710fcb8', 'inventory'],
  // Lifecycle projection preserves S7 admission; completed reads enforce opening and closing dates.
  ['1d26a6017bc13b2b6bbe6c5bc4d1b43c4f8e763c3c40985be0dcc683185df417', 'inventory'],
  ['70edb519f5008a4d644c9e1baf1871a4ca41baefcc27d2c3981e626c0a4b6d71', 'transactions'],
  ['3db04990951913cfcc75273fa1c136f3dcf822a73300d448561bcd68667af97e', 'pending'],
  // Exact C3 negative projection control retains status and all admission guards.
  ['6109850ec7cdc7cd772da1888ad8a728b353a1ca09805f19f0034c0c4b8588ba', 'inventory'],
  // Same bounded transaction mapping, restricted to pending observations.
  ['8b84eb88aa31d18c97b4cd0e59c721279b402a8ecadb1a5b001b46a4171151c7', 'pending'],
  // Combined inventory projects status without changing existing owner and sync guards.
  ['0bb49df42fddfeedcc2796fc9e3439370d3f8357e7df5533ee630a9265a6623a', 'inventory'],
  // Preserve owner labels and admission guards while projecting sync/backfill state.
  ['0239a5f64276273f4ed309067a6f6832060381e5dcfb9e5ffd4384e0f94fe4ff', 'inventory'],
  // Reviewed disclosure-lane inventory remains recognized by both replay adapters.
  ['f59e424db37962d07a19535fca9f16ee42d5a3375dfefd07ac4080542425238f', 'inventory'],
  // Head admission predicates plus the entity label; reviewed projection only.
  ['9835ead2939be8882776ae37a0b65b11ffd5bb758d575c727b56b7f3d7e08475', 'inventory'],
  ['0560a90893bdbca03eb46f39580b9d0e6fd87070fe7c3560a58d12de0a571b2e', 'inventory'],
  // Same bounded owner inventory plus the confirmed entity display label.
  // SQL remains byte-exact; no tenant, bind, join or coverage guard changes.
  ['3bd85475b3f1ef8da89e44ed0f7d798b3f3c8a471f11cd551db4e5654a1922b1', 'inventory'],
  // The merged inventory retains owner-reviewed account kinds and adds the
  // confirmed entity kind. No tenant, limit, join or admission guard changes.
  ['085a3cb746a3831a3f0a640f08a0ffbd57297d917c3e1dfe483d8d581d74efa6', 'inventory'],
  // Same bounded inventory, with confirmed entity type for business snapshots.
  ['8d1126285386dfebc08c6d886859e8ee4cd569a519b4f9349e01db85ef0367ba', 'inventory'],
  ['4854d478915c18d7ae5b6a21138d35925f4053a5c5bf0f5499f412a88dea0c17', 'inventory'],
  ['511315a8f707696def73f2bcdf1759704fa16b1f636dabc5c983a4fdc562f3a6', 'inventory'],
  ['75a8b53f9dd622790714fac513fd4d5f38797b9a7f7667bf5967b80891223c7d', 'transactions'],
  ['52e835bb7e812bb49c4b295f6bc663cc1a365d0fb13974d824997bf47fc45209', 'balances'],
  ['e29880643e5fdfd0101290335d6e28395a1858558d043ca18de061e2f8b97fcd', 'balances'],
  // SimpleFIN balance role and fenced observation cutoff retained from S2.
  ['9fd1565b305eed1ed63e8436e7474a597176ef1ae2ad1dbdc655f7830b758924', 'balances'],
  // Same read and cutoff with the saved balance timestamp projected.
  ['0f49ff1d1a41a2e455399302e9f59f89256cfbdfdf45afd65ddd561e8e2a7db8', 'balances'],
  ['494d1fc11fddce75d568db0b3a2086a231df71f3f057cdf1470bb783e3e70baf', 'balances'],
]);
