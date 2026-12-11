import "dotenv/config";
import {
  defineConfig as ormConfig,
  postgres17,
  postgresDriver,
} from "@prisma/orm-postgres/config";
import { definePrismaConfig } from "prisma/config";

export default definePrismaConfig({
  orm: ormConfig({
    contract: {
      path: "./prisma/contract.prisma",
      requiredCapabilities: [...postgres17, ...postgresDriver],
    },
    output: "./prisma/generated",
    db: {
      connection: process.env.DATABASE_URL!,
    },
  }),
});
