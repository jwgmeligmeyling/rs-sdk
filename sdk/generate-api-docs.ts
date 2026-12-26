#!/usr/bin/env bun
/**
 * Generate sdk/API.md from the TypeScript syntax tree.
 *
 * Usage:
 *   bun sdk/generate-api-docs.ts
 *   bun sdk/generate-api-docs.ts --check
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import ts from 'typescript';

interface MethodDoc {
    name: string;
    signature: string;
    description: string;
}

interface PropertyDoc {
    signature: string;
    description: string;
}

interface TypeDoc {
    name: string;
    description: string;
    properties: PropertyDoc[];
}

interface EventDoc {
    name: string;
    fields: string[];
    filters: string[];
    description: string;
}

interface ApiModel {
    botActionsMethods: MethodDoc[];
    sdkMethods: MethodDoc[];
    nervesMethods: MethodDoc[];
    events: EventDoc[];
    nervesTypes: TypeDoc[];
    resultTypes: TypeDoc[];
}

function sourceFile(path: string, source: string): ts.SourceFile {
    return ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
    return ts.canHaveModifiers(node) && Boolean(ts.getModifiers(node)?.some(modifier => modifier.kind === kind));
}

function isPublic(node: ts.Node): boolean {
    return !hasModifier(node, ts.SyntaxKind.PrivateKeyword) &&
        !hasModifier(node, ts.SyntaxKind.ProtectedKeyword);
}

function normalizeCode(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

function descriptionFor(node: ts.Node): string {
    const docs = ts.getJSDocCommentsAndTags(node).filter(ts.isJSDoc);
    const comment = docs.at(-1)?.comment;
    return normalizeCode(ts.getTextOfJSDocComment(comment) ?? '');
}

function methodName(node: ts.MethodDeclaration, file: ts.SourceFile): string {
    if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) || ts.isNumericLiteral(node.name)) {
        return node.name.text;
    }
    return normalizeCode(node.name.getText(file));
}

function methodSignature(node: ts.MethodDeclaration, file: ts.SourceFile): string {
    const asyncPrefix = hasModifier(node, ts.SyntaxKind.AsyncKeyword) ? 'async ' : '';
    const typeParameters = node.typeParameters?.length
        ? `<${node.typeParameters.map(parameter => normalizeCode(parameter.getText(file))).join(', ')}>`
        : '';
    const parameters = node.parameters
        .map(parameter => normalizeCode(parameter.getText(file)))
        .join(', ');
    const returnType = node.type ? normalizeCode(node.type.getText(file)) : 'unknown';
    return `${asyncPrefix}${methodName(node, file)}${typeParameters}(${parameters}): ${returnType}`;
}

function extractPublicClassMethods(
    path: string,
    source: string,
    className: string
): MethodDoc[] {
    const file = sourceFile(path, source);
    const classNode = file.statements.find(
        (statement): statement is ts.ClassDeclaration =>
            ts.isClassDeclaration(statement) && statement.name?.text === className
    );
    if (!classNode) {
        throw new Error(`Class ${className} was not found in ${path}`);
    }

    const methods = classNode.members.filter((member): member is ts.MethodDeclaration =>
        ts.isMethodDeclaration(member) && isPublic(member) && !ts.getJSDocTags(member).some(tag => tag.tagName.text === 'internal')
    );
    const overloaded = new Set(methods.filter(method => !method.body).map(method => methodName(method, file)));

    return methods
        .filter(method => !method.body || !overloaded.has(methodName(method, file)))
        .map(method => ({
            name: methodName(method, file),
            signature: methodSignature(method, file),
            description: descriptionFor(method),
        }));
}

/** The names of an object type's members, following a reference to a type of the same file. */
function memberNames(type: ts.Node | undefined, file: ts.SourceFile): string[] {
    if (type && ts.isTypeReferenceNode(type)) {
        const name = type.typeName.getText(file);
        return memberNames(file.statements.find((statement): statement is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(statement) && statement.name.text === name)?.type, file);
    }
    return type && ts.isTypeLiteralNode(type) ? type.members.map(member => member.name!.getText(file)) : [];
}

function extractEvents(path: string, source: string): EventDoc[] {
    const file = sourceFile(path, source);
    const properties = (name: string) => file.statements
        .filter((statement): statement is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(statement) && statement.name.text === name)
        .flatMap(statement => [...statement.members])
        .filter(ts.isPropertySignature);
    const filters = new Map(properties('Filters').map(property => [property.name.getText(file), memberNames(property.type, file)]));

    return properties('NervousEvents').map(property => {
        const name = property.name.getText(file);
        return { name, fields: memberNames(property.type, file), filters: filters.get(name) ?? [], description: descriptionFor(property) };
    });
}

const isResultType = (name: string) => name.endsWith('Result') || name.endsWith('State') || name.startsWith('GE') || name.startsWith('Market');

function extractTypes(path: string, source: string, wanted: (name: string) => boolean = isResultType): TypeDoc[] {
    const file = sourceFile(path, source);

    return file.statements
        .filter((statement): statement is ts.InterfaceDeclaration =>
            ts.isInterfaceDeclaration(statement) &&
            hasModifier(statement, ts.SyntaxKind.ExportKeyword) &&
            wanted(statement.name.text)
        )
        .map(statement => ({
            name: statement.name.text,
            description: descriptionFor(statement),
            properties: statement.members
                .filter((member): member is ts.PropertySignature =>
                    ts.isPropertySignature(member) && Boolean(member.name)
                )
                .map(property => ({
                    signature: normalizeCode(property.getText(file)).replace(/;$/, ''),
                    description: descriptionFor(property),
                })),
        }));
}

function markdownCell(text: string): string {
    return text
        .replace(/\|/g, '\\|')
        .replace(/\r?\n/g, ' ');
}

function methodCategory(name: string, surface: 'actions' | 'sdk'): string {
    const lower = name.toLowerCase();

    if (name.includes('GE') || name.startsWith('getMarket')) return 'Grand Exchange';

    if (surface === 'actions') {
        if (lower.includes('dialog') || lower.includes('blocking') || lower.includes('tutorial')) return 'UI & Dialog';
        if (lower.includes('walk')) return 'Movement';
        if (lower.includes('mine')) return 'Mining';
        if (lower.includes('fletch') || lower.includes('craft') || lower.includes('smith') || lower.includes('enchant') || lower.includes('string')) {
            return 'Crafting & Smithing';
        }
        if (lower.includes('attack') || lower.includes('equip') || lower.includes('eat') || lower.includes('cast')) {
            return 'Combat & Equipment';
        }
        if (lower.includes('chop') || lower.includes('burn')) return 'Woodcutting & Firemaking';
        if (lower.includes('pickup')) return 'Items & Inventory';
        if (lower.includes('door')) return 'Doors';
        if (lower.includes('talk') || lower.includes('interact') || lower.includes('pickpocket')) return 'NPC & Object Interaction';
        if (lower.includes('trade')) return 'Player Trading';
        if (lower.includes('shop') || lower.includes('buy') || lower.includes('sell')) return 'Shopping';
        if (lower.includes('bank') || lower.includes('deposit') || lower.includes('withdraw')) return 'Banking';
        if (lower.includes('wait')) return 'Condition Waiting';
        if (lower.includes('prayer')) return 'Prayer';
        return 'Other';
    }

    if (lower.startsWith('get') || (lower.startsWith('find') && !lower.includes('path')) || lower.startsWith('is')) {
        return 'State Access';
    }
    if (lower.startsWith('scan')) return 'On-Demand Scanning';
    if (lower.startsWith('send') || lower === 'say' || lower === 'clickdialogbytext') return 'Raw Actions';
    if (lower.includes('path')) return 'Pathfinding';
    if (lower.includes('wait')) return 'Condition Waiting';
    if (lower.includes('connect') || lower.includes('connection') || lower.startsWith('onstate')) return 'Connection & Subscriptions';
    return 'Other';
}

function renderMethodRows(lines: string[], methods: MethodDoc[]): void {
    lines.push('| Signature | Description |', '|---|---|');
    for (const method of methods) {
        const description = method.description || '_No description provided._';
        lines.push(`| \`${markdownCell(method.signature)}\` | ${markdownCell(description)} |`);
    }
    lines.push('');
}

function renderMethodGroups(
    lines: string[],
    methods: MethodDoc[],
    surface: 'actions' | 'sdk'
): void {
    const groups = new Map<string, MethodDoc[]>();
    for (const method of methods) {
        const category = methodCategory(method.name, surface);
        const group = groups.get(category) ?? [];
        group.push(method);
        groups.set(category, group);
    }

    for (const [category, group] of groups) {
        lines.push(`### ${category}`, '');
        renderMethodRows(lines, group);
    }
}

function renderTypes(lines: string[], types: TypeDoc[]): void {
    for (const type of types) {
        lines.push(`### ${type.name}`, '');
        if (type.description) lines.push(type.description, '');
        lines.push('```typescript', `interface ${type.name} {`);
        for (const property of type.properties) {
            if (property.description) {
                lines.push(`  /** ${property.description.replace(/\*\//g, '*\\/')} */`);
            }
            lines.push(`  ${property.signature};`);
        }
        lines.push('}', '```', '');
    }
}

function renderApiMarkdown(model: ApiModel): string {
    const lines: string[] = [
        '# SDK API Reference',
        '',
        '> Auto-generated from TypeScript source. Do not edit directly.',
        '> Run `bun run docs:api` to regenerate or `bun run docs:api:check` to verify it.',
        '',
        '## Execution model',
        '',
        '- `bot.*` methods are high-level helpers. They attempt to observe method-specific evidence such as movement, inventory, XP, dialog, or state changes. When a method returns a result, inspect its `success` and any `reason` or `message`: the strength of completion evidence varies by method.',
        '- `sdk.send*` methods are low-level browser-client dispatches. A successful `ActionResult` means the enhanced browser client accepted and dispatched the command; it does **not** prove that the game server processed it or that the intended game effect occurred.',
        '- Methods whose signature returns `Promise<...>` are asynchronous and must be awaited. In particular, `scanNearbyLocs()` and `scanGroundItems()` return promises.',
        '- `getInventory().length` is the number of occupied slots. `InventoryItem.count` is the quantity in that one slot, and `findInventoryItem()` returns the first matching slot rather than an aggregate across matching slots.',
        '',
        '## BotActions (high-level)',
        '',
    ];

    renderMethodGroups(lines, model.botActionsMethods, 'actions');

    lines.push('---', '', '## BotSDK (low-level)', '');
    renderMethodGroups(lines, model.sdkMethods, 'sdk');

    lines.push('---', '', '## NervousSystem (events and handlers)', '', 'Available as `nerves` in scripts and in `execute_code`. How it works: "Staying observant" in [README.md](README.md).', '');
    renderMethodRows(lines, model.nervesMethods);
    lines.push('### Events', '', 'Every event also has `type`, `tick` and `summary`, the event in words. Every filter can have `where: (event) => boolean` as well.', '');
    lines.push('| Event | Carries | Filters | When |', '|---|---|---|---|');
    const names = (list: string[]) => list.map(name => `\`${name}\``).join(', ');
    for (const event of model.events) {
        lines.push(`| \`${event.name}\` | ${names(event.fields)} | ${names(event.filters)} | ${markdownCell(event.description)} |`);
    }
    lines.push('');
    renderTypes(lines, model.nervesTypes);

    lines.push('---', '', '## Result and state types', '');
    renderTypes(lines, model.resultTypes);

    return `${lines.join('\n').trimEnd()}\n`;
}

export async function buildApiModel(sdkDir = import.meta.dir): Promise<ApiModel> {
    const actionsPath = join(sdkDir, 'actions.ts');
    const indexPath = join(sdkDir, 'index.ts');
    const typesPath = join(sdkDir, 'types.ts');
    const gePath = join(sdkDir, 'ge-types.d.ts');
    const marketPath = join(sdkDir, 'market.ts');
    const nervesPath = join(sdkDir, 'nervous-system.ts');
    const sensesPath = join(sdkDir, 'senses.ts');
    const [actionsSource, indexSource, typesSource, geSource, marketSource, nervesSource, sensesSource] = await Promise.all([
        readFile(actionsPath, 'utf8'),
        readFile(indexPath, 'utf8'),
        readFile(typesPath, 'utf8'),
        readFile(gePath, 'utf8'),
        readFile(marketPath, 'utf8'),
        readFile(nervesPath, 'utf8'),
        readFile(sensesPath, 'utf8'),
    ]);

    return {
        botActionsMethods: extractPublicClassMethods(actionsPath, actionsSource, 'BotActions'),
        sdkMethods: extractPublicClassMethods(indexPath, indexSource, 'BotSDK'),
        nervesMethods: extractPublicClassMethods(nervesPath, nervesSource, 'NervousSystem'),
        events: extractEvents(sensesPath, sensesSource),
        nervesTypes: extractTypes(nervesPath, nervesSource, name => ['HandlerOptions', 'HandlerContext', 'Pass'].includes(name)),
        resultTypes: [...extractTypes(typesPath, typesSource), ...extractTypes(gePath, geSource), ...extractTypes(marketPath, marketSource)],
    };
}

export async function generateApiMarkdown(sdkDir = import.meta.dir): Promise<string> {
    return renderApiMarkdown(await buildApiModel(sdkDir));
}

async function main(): Promise<void> {
    const check = process.argv.includes('--check');
    const sdkDir = import.meta.dir;
    const outputPath = join(sdkDir, 'API.md');
    const model = await buildApiModel(sdkDir);
    const markdown = renderApiMarkdown(model);

    if (check) {
        const current = await readFile(outputPath, 'utf8').catch(() => '');
        if (current !== markdown) {
            throw new Error('sdk/API.md is stale. Run `bun run docs:api` and commit the result.');
        }
        console.log(`Verified ${outputPath}`);
    } else {
        await writeFile(outputPath, markdown);
        console.log(`Generated ${outputPath}`);
    }

    console.log(`  - ${model.botActionsMethods.length} BotActions methods`);
    console.log(`  - ${model.sdkMethods.length} BotSDK methods`);
    console.log(`  - ${model.nervesMethods.length} NervousSystem methods and ${model.events.length} events`);
    console.log(`  - ${model.resultTypes.length} result/state types`);
}

if (import.meta.main) {
    main().catch(error => {
        console.error(error instanceof Error ? error.message : error);
        process.exitCode = 1;
    });
}
