import { z } from "zod";

/** One workflow-command annotation a step printed (`::error file=a.ts,line=3::message`). */
export const annotationSchema = z.object({
  level: z.enum(["error", "warning", "notice"]),
  message: z.string(),
  file: z.string().nullable(),
  line: z.int().nullable(),
  end_line: z.int().nullable(),
  title: z.string().nullable(),
});
