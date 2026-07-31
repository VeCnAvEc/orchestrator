import { InitialSchema1730000000000 } from "./1730000000000-InitialSchema";
import { BrownfieldAndMemory1730000100000 } from "./1730000100000-BrownfieldAndMemory";
import { Credentials1730000200000 } from "./1730000200000-Credentials";

/**
 * Every migration, in order. The API runs these on boot (STORE=postgres) and the
 * integration tests use the same list — one place to add the next one.
 */
export const MIGRATIONS = [
  InitialSchema1730000000000,
  BrownfieldAndMemory1730000100000,
  Credentials1730000200000,
];
