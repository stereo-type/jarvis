import { loadCatalog } from './config/catalog.ts';
import { readJson } from './config/schema.ts';
import { validateWorkflow } from './config/workflow.ts';
import { compileNativeWorkflow, isNativeWorkflow } from './config/workflow-v2.ts';
import { workflowRegistry } from './config/workflow-registry.ts';
import { localCinemaOperations } from './cinema/native-local.ts';
import { cinemaTelegramOperations } from './cinema/native-telegram.ts';

const args = process.argv.slice(2);
const [first, second] = args;
if (!first || args.length > 2) {
  console.error('Использование: node src/validate.ts <connection.json> <workflow-v1.json> или node src/validate.ts <workflow-v2.json>');
  process.exitCode = 2;
} else {
  const file = second ?? first;
  try {
    const raw = await readJson(file);
    if (isNativeWorkflow(raw)) {
      const { graph, nodes } = compileNativeWorkflow(raw, workflowRegistry.withOperations([...localCinemaOperations,...cinemaTelegramOperations]), file);
      console.log(graph.id + ' (v2): проверено узлов — ' + nodes.size + '.');
    } else {
      if (!second) throw new Error('schemaVersion: для проверки v1 укажите файл подключения и граф');
      const catalog = await loadCatalog(first);
      const graph = validateWorkflow(raw, catalog, file);
      console.log(catalog.service + ' v' + catalog.major + ': ' + [...catalog.operations.keys()].join(', '));
      console.log(graph.id + ' (ревизия ' + graph.revision + '): проверено узлов — ' + graph.nodes + '.');
    }
  } catch (error) {
    console.error('Ошибка проверки ' + args.join(', ') + ': ' + (error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
