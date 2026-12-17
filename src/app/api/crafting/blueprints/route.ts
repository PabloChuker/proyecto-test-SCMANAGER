// =============================================================================
// AL FILO — GET /api/crafting/blueprints
//
// Returns all blueprints from DB with materials, quality modifiers, reward
// pools, and category tree. Replaces the old static JSON approach.
//
// Response shape:
//   { blueprints: Blueprint[], categories: Category[] }
// =============================================================================

import { NextResponse, type NextRequest } from "next/server";
import { sql } from "@/lib/db";
import { resolveEffectiveGv } from "@/lib/onlineVersions";

export const dynamic = "force-dynamic";

// ─── Types ──────────────────────────────────────────────────────────────────

interface MaterialEntry {
  resourceUuid: string;
  resourceName: string;
  resourceKey: string;
  description: string;
  refinedName: string | null;
  boxSizes: number[];
  quantityScu: number;
  minQuality: number;
}

interface ModifierEntry {
  propertyKey: string;
  qualityMin: number;
  qualityMax: number;
  atMinQuality: number;
  atMaxQuality: number;
}

interface Part {
  groupKey: string;
  groupName: string;
  requiredCount: number;
  materials: MaterialEntry[];
  modifiers: ModifierEntry[];
}

interface RewardPool {
  poolUuid: string;
  poolKey: string;
}

interface BaseStats {
  // ── Armor ──
  damageReduction: number | null;          // 0.4 = 40%
  tempMinCelsius: number | null;           // -70
  tempMaxCelsius: number | null;           // 100
  radiationCapacityRem: number | null;
  radiationScrubRemS: number | null;
  carryingCapacityUscu: number | null;
  // ── Weapon ──
  weaponDamageAlpha: number | null;        // alpha damage per shot (sum all types)
  weaponRateOfFireRpm: number | null;      // RPM (from DescriptionData display)
}

interface Blueprint {
  uuid: string;
  key: string;
  kind: string;
  outputName: string;
  outputClass: string;
  outputType: string;
  outputSubtype: string;
  outputGrade: string;
  tierIndex: number;
  craftTimeSeconds: number;
  isDefault: boolean;
  parts: Part[];
  qualityEffects: Record<string, { atMinQuality: number; atMaxQuality: number }>;
  rewardPools: RewardPool[];
  baseStats: BaseStats | null;             // null si no es armadura craftable
}

interface SubCategory {
  id: string;
  name: string;
  count: number;
}

interface Category {
  id: string;
  name: string;
  subCategories: SubCategory[];
  count: number;
}

export async function GET(request: NextRequest) {
  try {
    // ── 0. Resolver la game_version ONLINE (kill-switch del admin).
    // SOLO se sirve data de esa version: nada de duplicar blueprints/materials
    // a traves de versiones viejas. Si no hay online resuelta (fallo de BD),
    // gv = null y caemos a sin-filtro (degradado, evita romper el endpoint).
    const gv = await resolveEffectiveGv(request.nextUrl.searchParams.get("gv"));
    const gvArgs: any[] = gv ? [gv] : [];
    const bpWhere = gv ? "WHERE game_version = $1" : "";

    // ── 1. Load blueprints (online version only) ──
    const bpRows: any[] = await sql.unsafe(`
      SELECT uuid, key, kind, category_uuid, output_uuid,
             output_class, output_type, output_subtype, output_grade,
             output_name, tier_index, craft_time_seconds, "default"
      FROM blueprints
      ${bpWhere}
      ORDER BY output_type, output_subtype, output_name
    `, gvArgs);

    // ── 2. Load all materials (grouped), enriched with resource metadata
    //       (description, key, refining chain) and container box sizes. ──
    const matRows: any[] = await sql.unsafe(`
      SELECT
        bm.id, bm.blueprint_uuid, bm.group_key, bm.group_name, bm.required_count,
        bm.resource_uuid, bm.resource_name, bm.quantity_scu, bm.min_quality,
        bm.modifier_property_uuid, bm.modifier_property_key,
        bm.modifier_quality_min, bm.modifier_quality_max,
        bm.modifier_at_min_quality, bm.modifier_at_max_quality,
        r.key         AS resource_key,
        r.name        AS real_resource_name,
        r.description AS resource_description,
        r.refined_uuid,
        r.refined_name,
        COALESCE(bs.sizes, '{}'::numeric[]) AS box_sizes
      FROM blueprint_materials bm
      LEFT JOIN resources r ON r.uuid = bm.resource_uuid
        ${gv ? "AND r.game_version = $1" : ""}
      LEFT JOIN LATERAL (
        SELECT array_agg(box_size ORDER BY box_size)::numeric[] AS sizes
        FROM resources_box_sizes
        WHERE resource_uuid = bm.resource_uuid
          ${gv ? "AND game_version = $1" : ""}
      ) bs ON TRUE
      ${gv ? "WHERE bm.game_version = $1" : ""}
      ORDER BY bm.blueprint_uuid, bm.group_key, bm.resource_name
    `, gvArgs);

    // ── 3. Load reward pools ──
    const poolRows: any[] = await sql.unsafe(`
      SELECT id, blueprint_uuid, pool_uuid, pool_key
      FROM blueprint_rewardpool
      ${gv ? "WHERE game_version = $1" : ""}
      ORDER BY blueprint_uuid
    `, gvArgs);

    // Armor/weapon base stats: misma version online que el resto.
    const armorWhere = gv ? "WHERE game_version = $1" : "";
    const weaponWhere = gv ? "WHERE game_version = $1" : "";
    const armorArgs: any[] = gvArgs;

    // ── 3b. Load armor base stats indexed by class_name.
    const armorRows: any[] = await sql.unsafe(`
      SELECT DISTINCT ON (class_name)
        class_name, damage_reduction,
        temp_min_celsius, temp_max_celsius,
        radiation_capacity_rem, radiation_scrub_rem_s,
        carrying_capacity_uscu
      FROM armor_items
      ${armorWhere}
      ORDER BY class_name, game_version DESC
    `, armorArgs);

    // ── 3c. Load weapon base stats (online versions only).
    const weaponRows: any[] = await sql.unsafe(`
      SELECT DISTINCT ON (class_name)
        class_name, damage_alpha_total, rate_of_fire_rpm
      FROM fps_weapon_items
      ${weaponWhere}
      ORDER BY class_name, game_version DESC
    `, armorArgs);

    // ── 4. Index materials by blueprint_uuid ──
    const matByBp = new Map<string, any[]>();
    for (const row of matRows) {
      const bpId = String(row.blueprint_uuid);
      if (!matByBp.has(bpId)) matByBp.set(bpId, []);
      matByBp.get(bpId)!.push(row);
    }

    // ── 5. Index pools by blueprint_uuid ──
    const poolByBp = new Map<string, RewardPool[]>();
    for (const row of poolRows) {
      const bpId = String(row.blueprint_uuid);
      if (!poolByBp.has(bpId)) poolByBp.set(bpId, []);
      poolByBp.get(bpId)!.push({
        poolUuid: String(row.pool_uuid),
        poolKey: row.pool_key || "",
      });
    }

    // ── 5b. Index armor + weapon base stats by class_name ──
    // Cada blueprint solo es de uno u otro tipo (armor xor weapon), así que
    // mergeamos en una única lookup. Los campos no aplicables van como null.
    const baseStatsByClass = new Map<string, BaseStats>();
    for (const row of armorRows) {
      const cn = row.class_name;
      if (!cn) continue;
      baseStatsByClass.set(cn, {
        damageReduction:      row.damage_reduction       === null ? null : Number(row.damage_reduction),
        tempMinCelsius:       row.temp_min_celsius        === null ? null : Number(row.temp_min_celsius),
        tempMaxCelsius:       row.temp_max_celsius        === null ? null : Number(row.temp_max_celsius),
        radiationCapacityRem: row.radiation_capacity_rem  === null ? null : Number(row.radiation_capacity_rem),
        radiationScrubRemS:   row.radiation_scrub_rem_s   === null ? null : Number(row.radiation_scrub_rem_s),
        carryingCapacityUscu: row.carrying_capacity_uscu  === null ? null : Number(row.carrying_capacity_uscu),
        weaponDamageAlpha:    null,
        weaponRateOfFireRpm:  null,
      });
    }
    for (const row of weaponRows) {
      const cn = row.class_name;
      if (!cn) continue;
      const existing = baseStatsByClass.get(cn);
      const stats: BaseStats = existing ?? {
        damageReduction: null, tempMinCelsius: null, tempMaxCelsius: null,
        radiationCapacityRem: null, radiationScrubRemS: null, carryingCapacityUscu: null,
        weaponDamageAlpha: null, weaponRateOfFireRpm: null,
      };
      stats.weaponDamageAlpha   = row.damage_alpha_total === null ? null : Number(row.damage_alpha_total);
      stats.weaponRateOfFireRpm = row.rate_of_fire_rpm   === null ? null : Number(row.rate_of_fire_rpm);
      baseStatsByClass.set(cn, stats);
    }

    // ── 6. Build blueprint objects ──
    const blueprints: Blueprint[] = [];
    const categoryMap = new Map<string, { subs: Map<string, number>; total: number }>();

    for (const bp of bpRows) {
      const bpId = String(bp.uuid);
      const rawMats = matByBp.get(bpId) || [];

      // Group materials by group_key
      const partMap = new Map<string, Part>();
      const qualityEffects: Record<string, { atMinQuality: number; atMaxQuality: number }> = {};

      for (const m of rawMats) {
        const gk = m.group_key || "UNKNOWN";
        if (!partMap.has(gk)) {
          // group_name suele venir como clave de localizacion sin traducir
          // ("@crafting_ui_slotname_shell"). En ese caso usamos el group_key
          // legible (debugName, ej "SHELL") como label del slot.
          const _gn = (typeof m.group_name === "string" && m.group_name && !m.group_name.startsWith("@"))
            ? m.group_name : (gk || m.group_name);
          partMap.set(gk, {
            groupKey: gk,
            groupName: _gn || gk,
            requiredCount: Number(m.required_count) || 1,
            materials: [],
            modifiers: [],
          });
        }
        const part = partMap.get(gk)!;

        // Add material (deduplicate by resource_uuid within same group).
        // Sitio.10 (2026-06-12, CRÍTICO): el import 4.8 escribe UNA fila por
        // MODIFICADOR y solo una del grupo lleva quantity_scu (las demás 0).
        // Quedarse con "la primera" tomaba la de 0 en 379 materiales (ej.
        // Aslarite de ADP Arms mostraba 0.0000 SCU debiendo ser 0.02). Si el
        // material ya existe, conservamos el MAX de quantity/minQuality.
        const existingMat = part.materials.find(
          (mat) => mat.resourceUuid === String(m.resource_uuid)
        );
        const qtyScu = (Number(m.quantity_scu) || 0) / 100;
        const minQ = Number(m.min_quality) || 0;
        if (existingMat) {
          if (qtyScu > existingMat.quantityScu) existingMat.quantityScu = qtyScu;
          if (minQ > existingMat.minQuality) existingMat.minQuality = minQ;
        } else {
          const rawSizes = Array.isArray(m.box_sizes) ? m.box_sizes : [];
          const boxSizes = rawSizes
            .map((s: any) => Number(s))
            .filter((n: number) => !Number.isNaN(n));
          part.materials.push({
            resourceUuid: String(m.resource_uuid),
            // Material real (resources.name). Para kind=item (componentes
            // crafteados que no estan en resources) cae al nombre del slot.
            resourceName: m.real_resource_name || m.resource_name || "",
            resourceKey: m.resource_key || "",
            description: m.resource_description || "",
            refinedName: m.refined_name || null,
            boxSizes,
            quantityScu: qtyScu,
            minQuality: minQ,
          });
        }

        // Add modifier (quality effect)
        if (m.modifier_property_key) {
          const alreadyHasMod = part.modifiers.some(
            (mod) => mod.propertyKey === m.modifier_property_key
          );
          if (!alreadyHasMod) {
            part.modifiers.push({
              propertyKey: m.modifier_property_key,
              qualityMin: Number(m.modifier_quality_min) || 0,
              qualityMax: Number(m.modifier_quality_max) || 1000,
              atMinQuality: Number(m.modifier_at_min_quality) || 0,
              atMaxQuality: Number(m.modifier_at_max_quality) || 0,
            });
          }

          // Build top-level quality effects summary (merge across parts)
          const propKey = m.modifier_property_key;
          if (!qualityEffects[propKey]) {
            qualityEffects[propKey] = {
              atMinQuality: Number(m.modifier_at_min_quality) || 0,
              atMaxQuality: Number(m.modifier_at_max_quality) || 0,
            };
          }
          // Some blueprints have same property across parts — take the one
          // with the biggest range
          const existing = qualityEffects[propKey];
          const range = Math.abs(
            (Number(m.modifier_at_max_quality) || 0) - (Number(m.modifier_at_min_quality) || 0)
          );
          const existingRange = Math.abs(existing.atMaxQuality - existing.atMinQuality);
          if (range > existingRange) {
            qualityEffects[propKey] = {
              atMinQuality: Number(m.modifier_at_min_quality) || 0,
              atMaxQuality: Number(m.modifier_at_max_quality) || 0,
            };
          }
        }
      }

      const outputType = bp.output_type || "Other";
      const outputSubtype = bp.output_subtype || "General";

      // Track categories
      if (!categoryMap.has(outputType)) {
        categoryMap.set(outputType, { subs: new Map(), total: 0 });
      }
      const cat = categoryMap.get(outputType)!;
      cat.total++;
      cat.subs.set(outputSubtype, (cat.subs.get(outputSubtype) || 0) + 1);

      blueprints.push({
        uuid: bpId,
        key: bp.key || "",
        kind: bp.kind || "creation",
        outputName: bp.output_name || "",
        outputClass: bp.output_class || "",
        outputType,
        outputSubtype,
        outputGrade: bp.output_grade || "",
        tierIndex: Number(bp.tier_index) || 0,
        craftTimeSeconds: Number(bp.craft_time_seconds) || 0,
        isDefault: bp.default === true,
        parts: Array.from(partMap.values()),
        qualityEffects,
        rewardPools: poolByBp.get(bpId) || [],
        baseStats: baseStatsByClass.get(bp.output_class) || null,
      });
    }

    // Sitio.10: regresión del datadumper en 4.8 — blueprints."default" vino
    // true para el 100% de las filas (en 4.7.0 eran 8/1044), así que el flag
    // perdió toda señal y el workbench mostraba "lo conocés por defecto" hasta
    // en los drops de misión. Si TODOS son default, lo neutralizamos: mejor
    // no afirmar nada que afirmar data falsa. (Fix real: parser del dumper.)
    if (blueprints.length > 0 && blueprints.every((b) => b.isDefault)) {
      for (const b of blueprints) b.isDefault = false;
    }

    // ── 7. Build category tree ──
    const categories: Category[] = [];
    for (const [typeName, data] of categoryMap) {
      const subCategories: SubCategory[] = [];
      for (const [subName, count] of data.subs) {
        subCategories.push({
          id: subName,
          name: subName,
          count,
        });
      }
      subCategories.sort((a, b) => a.name.localeCompare(b.name));
      categories.push({
        id: typeName,
        name: formatTypeName(typeName),
        subCategories,
        count: data.total,
      });
    }
    categories.sort((a, b) => a.name.localeCompare(b.name));

    return NextResponse.json({
      blueprints,
      categories,
      meta: {
        totalBlueprints: blueprints.length,
        totalCategories: categories.length,
        defaultCount: blueprints.filter((b) => b.isDefault).length,
        withRewards: blueprints.filter((b) => b.rewardPools.length > 0).length,
      },
    });
  } catch (error: any) {
    console.error("[API /crafting/blueprints] Error:", error?.message || error);
    return NextResponse.json(
      { error: "Failed to load blueprints", detail: error?.message || "Unknown" },
      { status: 500 },
    );
  }
}

/** Convert output_type like "Char_Armor_Torso" → "Armor - Torso" */
function formatTypeName(raw: string): string {
  // Common patterns: Char_Armor_Torso, WeaponPersonal, WeaponAttachment
  if (raw.startsWith("Char_Armor_")) {
    const part = raw.replace("Char_Armor_", "");
    return `Armor - ${part}`;
  }
  if (raw === "WeaponPersonal") return "FPS Weapons";
  if (raw === "WeaponAttachment") return "Weapon Attachments";
  return raw.replace(/_/g, " ");
}
