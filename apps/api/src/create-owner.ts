import { ownerPlan, upsertOwner } from '@reb/auth';
import { loadConfigOrExit } from '@reb/config';
import { createDatabase } from '@reb/db';
import { parseArgs } from 'node:util';
import { askHidden } from './hidden-input.ts';

// Creates an owner-level (admin) login, or resets its password if the e-mail
// already has one. There can be several owners (Hassan and a friend, say). To add
// one next to an existing owner, `--another` must be given, so a typo in the e-mail
// can't silently create a second admin. An e-mail that belongs to a firm user is refused, never promoted. The password is
// typed at a hidden prompt only, never passed as an argument or variable (those end up
// in shell history and process lists).
const usage =
  'Usage: create-owner --email <email> [--name <name>] [--another]   (the password is typed at a hidden prompt)';
const { values } = parseArgs({
  options: {
    email: { type: 'string' },
    name: { type: 'string' },
    another: { type: 'boolean', default: false },
  },
});
if (!values.email) {
  console.log(usage);
  process.exit(1);
}

const config = loadConfigOrExit();
const database = createDatabase(config.DATABASE_URL, { max: 1 });
try {
  const plan = await ownerPlan(database.db, values.email);
  if (plan === 'firm_user') throw new Error(`${values.email} belongs to a firm user; not changed`);
  if (plan === 'another' && !values.another) {
    throw new Error(
      `An owner already exists, and ${values.email} is a new e-mail. To add another admin, run the same command with --another.`,
    );
  }
  // Hidden prompt only: no password in the environment, shell history or process list.
  const password = await askHidden('Password (at least 10 characters): ');
  if ((await askHidden('Same password again: ')) !== password)
    throw new Error('The passwords differ');
  const { created } = await upsertOwner(database.db, {
    name: values.name ?? 'Owner',
    email: values.email,
    password,
  });
  console.log(created ? `Owner ${values.email} created.` : `Password for ${values.email} reset.`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await database.close();
}
