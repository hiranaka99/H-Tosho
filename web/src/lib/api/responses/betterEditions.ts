import { nullable } from "../../../../../server/src/contracts/guards";
import { isJob } from "./jobs";

export const isNullableJob = nullable(isJob);
