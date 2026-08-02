import { InitialSchema1730000000000 } from "./1730000000000-InitialSchema";
import { BrownfieldAndMemory1730000100000 } from "./1730000100000-BrownfieldAndMemory";
import { Credentials1730000200000 } from "./1730000200000-Credentials";
import { TaskRetryBudget1730000300000 } from "./1730000300000-TaskRetryBudget";
import { TaskComplexityPriority1730000400000 } from "./1730000400000-TaskComplexityPriority";
import { DesignerRoleAndHumanLane1730000500000 } from "./1730000500000-DesignerRoleAndHumanLane";
import { TaskModel1730000600000 } from "./1730000600000-TaskModel";
import { ProjectSkills1730000700000 } from "./1730000700000-ProjectSkills";

/**
 * Every migration, in order. The API runs these on boot (STORE=postgres) and the
 * integration tests use the same list — one place to add the next one.
 */
export const MIGRATIONS = [
  InitialSchema1730000000000,
  BrownfieldAndMemory1730000100000,
  Credentials1730000200000,
  TaskRetryBudget1730000300000,
  TaskComplexityPriority1730000400000,
  DesignerRoleAndHumanLane1730000500000,
  TaskModel1730000600000,
  ProjectSkills1730000700000,
];
