import { checkMigrationResumes } from "./helpers/migration-resume.mjs";

await checkMigrationResumes(import.meta.url);
