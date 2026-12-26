#!/usr/bin/env node
import './env.js';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import pkg from '../package.json' with { type: 'json' };
import { keepAliveConfig } from './config.js';
import { downloadFile } from './download.js';
import { createDownloadResult } from './download-result.js';
import { listCourses, readPage, startSessionRefresh } from './http.js';
import { parsePublicUrl, readSharedResource } from './shares.js';

parsePublicUrl(process.env.KEATS_PUBLIC_URL);
keepAliveConfig();

const server = new McpServer({ name: pkg.name, version: pkg.version });
const handleTool = fn => async (args, extra) => {
  try {
    return await fn(args, extra);
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: String(error?.message ?? error) }] };
  }
};
const jsonTool = fn =>
  handleTool(async (args, extra) => ({
    content: [{ type: 'text', text: JSON.stringify(await fn(args, extra), null, 2) }],
  }));
const readOnly = { readOnlyHint: true, openWorldHint: true };

const timetableUrl = process.env.KEATS_TIMETABLE_URL?.trim();
if (timetableUrl) {
  const { createTimetable } = await import('./timetable.js');
  server.registerTool(
    'timetable',
    {
      description:
        'Read KCL My Timetable classes, tutorials and exams starting in an inclusive Europe/London date range. Compare with the previous successful refresh. If stale or unavailable, report that changes are unknown. Only explicit cancellations count. A missing listing does not confirm cancellation. Leave missing exam details unknown.',
      inputSchema: {
        from: z.iso.date(),
        to: z.iso.date(),
        module: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('Module code or text in the title or description.'),
        refresh: z.boolean().default(false).describe('Fetch now instead of reusing the five-minute cache.'),
      },
      annotations: readOnly,
    },
    jsonTool(createTimetable(timetableUrl)),
  );
}

server.registerTool(
  'list_courses',
  { description: 'Read the KEATS course overview and its course links.', annotations: readOnly },
  jsonTool((_args, extra) => listCourses({ signal: extra?.signal })),
);
server.registerTool(
  'course',
  {
    description:
      'Read a course page, including its sections, activities, materials and links. Use a course ID from list_courses.',
    inputSchema: { course_id: z.coerce.number().int().positive() },
    annotations: readOnly,
  },
  jsonTool(({ course_id }, extra) => readPage(`/course/view.php?id=${course_id}`, { signal: extra?.signal })),
);
server.registerTool(
  'deadlines',
  {
    description: 'Read upcoming calendar events and assignment deadlines visible on KEATS.',
    annotations: readOnly,
  },
  jsonTool((_args, extra) => readPage('/calendar/view.php?view=upcoming', { signal: extra?.signal })),
);
server.registerTool(
  'read_page',
  {
    description:
      'Read text and links from a KEATS page, such as an assignment or resource. Only KEATS URLs are supported.',
    inputSchema: { url: z.string() },
    annotations: readOnly,
  },
  jsonTool(({ url }, extra) => readPage(url, { signal: extra?.signal })),
);
server.registerResource(
  'download',
  new ResourceTemplate('keats://download/{id}', { list: undefined }),
  { description: 'A temporary KEATS download. Available for five minutes and limited to 10 MiB.' },
  async (uri, { id }) => ({ contents: [{ uri: uri.href, ...(await readSharedResource(id)) }] }),
);
server.registerTool(
  'download_file',
  {
    description:
      'Download a KEATS file or video. Set transcribe to true to send video audio to OpenAI for transcription. Returns local paths and temporary links; video MCP resources contain only the transcript.',
    inputSchema: {
      url: z.string(),
      transcribe: z.boolean().default(false).describe('Send video audio to OpenAI for transcription.'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  handleTool(async ({ url, transcribe }, extra) =>
    createDownloadResult(await downloadFile(url, { signal: extra?.signal, transcribe })),
  ),
);

await server.connect(new StdioServerTransport());
void startSessionRefresh().catch(error => {
  console.error(`KEATS keep-alive could not start. ${error?.message ?? error}`);
});
