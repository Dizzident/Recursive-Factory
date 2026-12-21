import { getLogger } from "@/lib/logging/logger";
import { withProjectEnv } from "@/lib/project-user-runtime";
getLogger("x").info("hi");
console.log(Object.keys(withProjectEnv("p1")).length);
