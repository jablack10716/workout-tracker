import { useState, useEffect, useRef, useMemo } from 'react';
import {
  View,
  Text,
  ScrollView,
  TouchableOpacity,
  Alert,
  ActivityIndicator,
  TextInput,
  Platform,
  AppState,
  Modal,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as KeepAwake from 'expo-keep-awake';
import { supabase } from '../../src/lib/supabase';
import { SetRow, formatRirLabel, getSetTypeBadgeMeta } from '../../src/components/SetRow';
import {
  useActiveWorkoutStore,
  ActiveWorkoutExercise,
  ActiveWorkoutSet,
  SetType,
} from '../../src/store/useActiveWorkoutStore';
import {
  EQUIPMENT_LABELS,
  usePreferencesStore,
} from '../../src/store/usePreferencesStore';
import { useExercises, Exercise } from '../../src/hooks/useExercises';
import {
  X,
  Check,
  Timer,
  Plus,
  Minus,
  FastForward,
  Dumbbell,
  Sparkles,
  ArrowDown,
  Layers,
  Flame,
  Zap,
  CheckCircle2,
  RefreshCw,
  Search,
} from 'lucide-react-native';
import {
  EquipmentFilterMode,
  calculateEstimated1RM,
  getDefaultStartingWeight,
  getSetTonnage,
  isWorkingCompletedSet,
  matchesEquipmentFilter,
  normalizeMuscleGroup,
  resolveExerciseEquipment,
} from '../../src/utils/analyticsEngine';
import { getTargetRIR } from '../../src/utils/autoRegEngine';
import { getSupersetSynergy } from '../../src/utils/supersetSynergy';
import * as Haptics from 'expo-haptics';

const KEEP_AWAKE_TAG = 'active-workout';
const SET_TYPE_ORDER: readonly SetType[] = ['normal', 'warmup', 'drop', 'failure'];
const RIR_CYCLE: ReadonlyArray<number | null> = [null, 0, 1, 2, 3, 4];

function cycleSetTypeValue(current?: SetType): SetType {
  const idx = SET_TYPE_ORDER.indexOf(current || 'normal');
  return SET_TYPE_ORDER[(idx + 1) % SET_TYPE_ORDER.length];
}

function cycleRirValue(current?: number | null): number | null {
  const normalized = current !== null && current !== undefined && current >= 4 ? 4 : current ?? null;
  const idx = RIR_CYCLE.indexOf(normalized);
  return RIR_CYCLE[(idx + 1) % RIR_CYCLE.length];
}

function formatRepRange(min?: number | null, max?: number | null): string | null {
  if (min && max) {
    return min === max ? `${min} reps` : `${min}–${max} reps`;
  }
  const single = max || min;
  return single ? `${single} reps` : null;
}

function isUnifiedSupersetRoundComplete(slots: ActiveWorkoutSet[]): boolean {
  if (slots.length === 0) return false;
  if (!slots.some((s) => s.is_completed)) return false;
  const positiveRepSlots = slots.filter((s) => (parseInt(s.reps, 10) || 0) > 0);
  return positiveRepSlots.length > 0
    ? positiveRepSlots.every((s) => s.is_completed)
    : slots.every((s) => s.is_completed);
}

function isCappedDumbbellExercise(
  ex: Pick<ActiveWorkoutExercise, 'is_bodyweight_only' | 'equipment' | 'name'>,
  maxDumbbellWeightLbs: number | null
): boolean {
  if (ex.is_bodyweight_only || !maxDumbbellWeightLbs || maxDumbbellWeightLbs <= 0) {
    return false;
  }
  const eq = ex.equipment || resolveExerciseEquipment(ex);
  return eq === 'dumbbell';
}

function isExerciseAtDbCap(
  ex: ActiveWorkoutExercise,
  maxDumbbellWeightLbs: number | null
): boolean {
  if (!isCappedDumbbellExercise(ex, maxDumbbellWeightLbs)) return false;
  const cap = maxDumbbellWeightLbs!;
  if ((parseFloat(ex.next_target_weight) || 0) >= cap) return true;
  return ex.sets.some(
    (s) => isWorkingCompletedSet(s) && (parseFloat(s.weight) || 0) >= cap
  );
}

function recomputeAutoTargets(
  ex: ActiveWorkoutExercise,
  nextSets: ActiveWorkoutSet[],
  maxDumbbellWeightLbs: number | null,
  opts?: { clonedWeight?: string; clonedReps?: string }
): { next_target_weight: string; next_target_reps: string } {
  const isCappedDb = isCappedDumbbellExercise(ex, maxDumbbellWeightLbs);
  const working = nextSets.filter((s) => isWorkingCompletedSet(s));

  let nextTargetWeight = ex.next_target_weight;
  if (!ex.is_bodyweight_only && !ex.is_target_weight_manually_edited) {
    const completedWeights = working
      .map((s) => parseFloat(s.weight))
      .filter((w) => !isNaN(w) && w > 0);
    if (completedWeights.length > 0) {
      const rawMaxW = Math.max(...completedWeights);
      nextTargetWeight = String(
        isCappedDb ? Math.min(rawMaxW, maxDumbbellWeightLbs!) : rawMaxW
      );
    } else if (opts?.clonedWeight !== undefined) {
      const parsedClone = parseFloat(opts.clonedWeight);
      nextTargetWeight =
        !isNaN(parsedClone) && parsedClone > 0 && isCappedDb
          ? String(Math.min(parsedClone, maxDumbbellWeightLbs!))
          : opts.clonedWeight;
    }
  }

  let nextTargetReps = ex.next_target_reps || '';
  if (ex.is_bodyweight_only && !ex.is_target_reps_manually_edited) {
    const completedReps = working
      .map((s) => parseInt(s.reps, 10))
      .filter((r) => !isNaN(r) && r > 0);
    if (completedReps.length > 0) {
      nextTargetReps = String(Math.max(...completedReps));
    } else if (opts?.clonedReps !== undefined) {
      nextTargetReps = opts.clonedReps;
    }
  } else if (isCappedDb && !ex.is_target_reps_manually_edited) {
    const cap = maxDumbbellWeightLbs!;
    const atCapSets = working.filter((s) => (parseFloat(s.weight) || 0) >= cap);
    if (atCapSets.length > 0) {
      const maxRepsAtCap = Math.max(
        0,
        ...atCapSets.map((s) => parseInt(s.reps, 10) || 0)
      );
      const currentRepGoal =
        ex.target_rep_max ??
        ex.target_rep_min ??
        (parseInt(ex.next_target_reps || '10', 10) || 10);
      const promotedReps =
        maxRepsAtCap >= currentRepGoal
          ? Math.min(30, maxRepsAtCap + 1)
          : Math.max(currentRepGoal, maxRepsAtCap);
      nextTargetReps = String(promotedReps);
    }
  }

  return {
    next_target_weight: nextTargetWeight,
    next_target_reps: nextTargetReps,
  };
}

interface ExerciseHistoryEntry {
  nextTargetWeight: number | null;
  nextTargetReps: number | null;
  lastCompletedWeight: number | null;
  lastCompletedReps: number | null;
  maxCompletedWeight: number | null;
  completedSets: Array<{ set_number: number; weight: number | null; reps: number | null }>;
}

async function fetchExerciseHistoryMap(
  userId: string,
  exerciseIds: string[]
): Promise<Record<string, ExerciseHistoryEntry>> {
  const exerciseHistoryMap: Record<string, ExerciseHistoryEntry> = {};
  if (!userId || exerciseIds.length === 0) return exerciseHistoryMap;

  try {
    const { data: pastData, error: pErr } = await supabase
      .from('session_exercises')
      .select(
        `
          id,
          exercise_id,
          next_target_weight,
          next_target_reps,
          sessions!inner (
            id,
            user_id,
            status,
            completed_at,
            started_at
          ),
          session_sets (*)
        `
      )
      .eq('sessions.user_id', userId)
      .eq('sessions.status', 'completed')
      .in('exercise_id', exerciseIds);

    if (!pErr && pastData) {
      pastData.sort((a: any, b: any) => {
        const dateA = new Date(a.sessions?.completed_at || a.sessions?.started_at || 0).getTime();
        const dateB = new Date(b.sessions?.completed_at || b.sessions?.started_at || 0).getTime();
        return dateB - dateA;
      });

      for (const row of pastData) {
        const exId = row.exercise_id;
        if (exerciseHistoryMap[exId]) continue;

        // Guardrail: exclude prior warmup sets when resolving working targets & ghost text
        const validSets = (row.session_sets || [])
          .filter((s: any) => isWorkingCompletedSet(s))
          .sort((a: any, b: any) => (a.set_number || 0) - (b.set_number || 0));

        const hasTargets =
          (row.next_target_weight !== null && row.next_target_weight !== undefined) ||
          (row.next_target_reps !== null && row.next_target_reps !== undefined);

        if (validSets.length === 0 && !hasTargets) {
          continue;
        }

        const completedSetsList = validSets.map((s: any) => ({
          set_number: s.set_number,
          weight: s.weight !== null && s.weight !== undefined ? Number(s.weight) : null,
          reps: s.reps !== null && s.reps !== undefined ? Number(s.reps) : null,
        }));

        const lastCompleted = completedSetsList[completedSetsList.length - 1];
        const validWeights = completedSetsList
          .map((s: any) => s.weight)
          .filter((w: any): w is number => w !== null && !isNaN(w));
        const maxCompletedW = validWeights.length > 0 ? Math.max(...validWeights) : null;

        exerciseHistoryMap[exId] = {
          nextTargetWeight:
            row.next_target_weight !== null && row.next_target_weight !== undefined
              ? Number(row.next_target_weight)
              : null,
          nextTargetReps:
            row.next_target_reps !== null && row.next_target_reps !== undefined
              ? Number(row.next_target_reps)
              : null,
          lastCompletedWeight: lastCompleted?.weight ?? null,
          lastCompletedReps: lastCompleted?.reps ?? null,
          maxCompletedWeight: maxCompletedW,
          completedSets: completedSetsList,
        };
      }
    }
  } catch (err) {
    console.warn('Error fetching exercise history:', err);
  }

  return exerciseHistoryMap;
}

function normalizeWorkoutSupersetGrouping(
  exercises: ActiveWorkoutExercise[]
): ActiveWorkoutExercise[] {
  const counts = new Map<string, number>();
  for (const ex of exercises) {
    if (ex.superset_id) {
      counts.set(ex.superset_id, (counts.get(ex.superset_id) || 0) + 1);
    }
  }

  const orderMap = new Map<string, Map<number, number>>();
  counts.forEach((cnt, sId) => {
    if (cnt < 2) return;
    const members = exercises
      .map((ex, idx) => ({ idx, order: Number(ex.superset_order) || 1 }))
      .filter(({ idx }) => exercises[idx].superset_id === sId)
      .sort((a, b) => a.order - b.order || a.idx - b.idx);
    const rankByIdx = new Map<number, number>();
    members.forEach((m, pos) => rankByIdx.set(m.idx, pos + 1));
    orderMap.set(sId, rankByIdx);
  });

  return exercises.map((ex, idx) => {
    const sId = ex.superset_id;
    if (!sId || (counts.get(sId) || 0) < 2) {
      return {
        ...ex,
        superset_id: null,
        superset_order: 1,
      };
    }
    return {
      ...ex,
      superset_id: sId,
      superset_order: orderMap.get(sId)?.get(idx) ?? (Number(ex.superset_order) || 1),
    };
  });
}

function buildWorkoutExercisesFromRoutineRows(
  rawExercises: any[],
  exerciseHistoryMap: Record<string, ExerciseHistoryEntry>,
  prefsSnapshot: { defaultRestSeconds: number; maxDumbbellWeightLbs: number | null }
): ActiveWorkoutExercise[] {
  const fallbackRest = prefsSnapshot.defaultRestSeconds || 60;
  const maxDbCap = prefsSnapshot.maxDumbbellWeightLbs;

  const items: ActiveWorkoutExercise[] = rawExercises.map((re: any) => {
    const exObj = re.exercises || {};
    const exId = exObj.id || re.exercise_id;
    const isBw = Boolean(exObj.is_bodyweight_only);
    const isUni = Boolean(exObj.is_unilateral);
    const eq = resolveExerciseEquipment(exObj);
    const clampDb = (w: number) =>
      eq === 'dumbbell' && maxDbCap && maxDbCap > 0 ? Math.min(w, maxDbCap) : w;
    const plannedSetsCount = Math.max(1, Number(re.planned_sets) || 3);
    const history = exerciseHistoryMap[exId];
    const prescribedMaxReps = re.target_rep_max ?? re.target_reps ?? null;
    const prescribedMinReps = re.target_rep_min ?? re.target_reps ?? null;

    let baseWeight: string;
    let baseReps: string;
    let exPrevPerfSummary: string = '—';

    if (
      history &&
      (history.nextTargetWeight !== null ||
        history.nextTargetReps !== null ||
        history.completedSets.length > 0)
    ) {
      const firstSet = history.completedSets[0];
      const lastSet = history.completedSets[history.completedSets.length - 1];

      if (isBw) {
        baseWeight = '0';
        baseReps =
          history.nextTargetReps !== null
            ? history.nextTargetReps.toString()
            : lastSet?.reps?.toString() ||
              firstSet?.reps?.toString() ||
              prescribedMaxReps?.toString() ||
              '10';
        exPrevPerfSummary =
          lastSet?.reps !== undefined && lastSet?.reps !== null
            ? `BW × ${lastSet.reps}`
            : firstSet?.reps !== undefined && firstSet?.reps !== null
            ? `BW × ${firstSet.reps}`
            : '—';
      } else {
        const resolvedWeight =
          history.nextTargetWeight !== null
            ? history.nextTargetWeight
            : history.lastCompletedWeight ?? history.maxCompletedWeight ?? firstSet?.weight;

        if (resolvedWeight !== null && resolvedWeight !== undefined) {
          baseWeight = clampDb(Number(resolvedWeight)).toString();
        } else if (re.target_weight) {
          baseWeight = clampDb(Number(re.target_weight)).toString();
        } else {
          baseWeight = String(getDefaultStartingWeight(exObj, maxDbCap));
        }

        baseReps =
          history.nextTargetReps !== null
            ? history.nextTargetReps.toString()
            : lastSet?.reps?.toString() ||
              firstSet?.reps?.toString() ||
              prescribedMaxReps?.toString() ||
              '10';

        if (lastSet && lastSet.weight !== null && lastSet.reps !== null) {
          exPrevPerfSummary = `${lastSet.weight} lbs × ${lastSet.reps}`;
        } else if (firstSet && firstSet.weight !== null && firstSet.reps !== null) {
          exPrevPerfSummary = `${firstSet.weight} lbs × ${firstSet.reps}`;
        } else if (re.target_weight) {
          exPrevPerfSummary = `${re.target_weight} lbs × ${prescribedMaxReps || 10}`;
        }
      }
    } else {
      if (isBw) {
        baseWeight = '0';
        baseReps = prescribedMaxReps ? prescribedMaxReps.toString() : '10';
        exPrevPerfSummary = '—';
      } else {
        baseWeight = re.target_weight
          ? clampDb(Number(re.target_weight)).toString()
          : String(getDefaultStartingWeight(exObj, maxDbCap));
        baseReps = prescribedMaxReps ? prescribedMaxReps.toString() : '10';
        exPrevPerfSummary = re.target_weight
          ? `${re.target_weight} lbs × ${prescribedMaxReps || 10}`
          : '—';
      }
    }

    const initialSets: ActiveWorkoutSet[] = [];
    for (let i = 1; i <= plannedSetsCount; i++) {
      const prevSetData = history?.completedSets?.[i - 1];
      const setWeight = baseWeight;
      let setReps = baseReps;
      let setPrevPerf = exPrevPerfSummary;

      if (prevSetData) {
        if (isBw) {
          if (prevSetData.reps !== null && prevSetData.reps !== undefined) {
            setReps = prevSetData.reps.toString();
            setPrevPerf = `BW × ${prevSetData.reps}`;
          }
        } else {
          if (prevSetData.reps !== null && prevSetData.reps !== undefined) {
            setReps = prevSetData.reps.toString();
          }
          if (
            prevSetData.weight !== null &&
            prevSetData.weight !== undefined &&
            prevSetData.reps !== null &&
            prevSetData.reps !== undefined
          ) {
            setPrevPerf = `${prevSetData.weight} lbs × ${prevSetData.reps}`;
          }
        }
      }

      initialSets.push({
        set_number: i,
        weight: setWeight,
        reps: setReps,
        prev_performance: setPrevPerf,
        is_completed: false,
        set_type: 'normal',
        rir: null,
      });
    }

    return {
      routine_exercise_id: re.id,
      exercise_id: exId,
      name: exObj.name || 'Exercise',
      default_rest_timer_seconds: exObj.default_rest_timer_seconds || fallbackRest,
      is_bodyweight_only: isBw,
      is_unilateral: isUni,
      equipment: eq,
      prev_performance: exPrevPerfSummary,
      next_target_weight: baseWeight,
      is_target_weight_manually_edited: false,
      next_target_reps: baseReps,
      is_target_reps_manually_edited: false,
      target_rep_min: prescribedMinReps,
      target_rep_max: prescribedMaxReps,
      is_swapped: false,
      superset_id: re.superset_id || null,
      superset_order: Number(re.superset_order) || 1,
      sets: initialSets,
    };
  });

  return normalizeWorkoutSupersetGrouping(items);
}

interface SupersetGroupItem {
  ex: ActiveWorkoutExercise;
  originalIndex: number;
  slotTag: string;
}

interface SupersetRoundCardProps {
  supersetId: string;
  letter: string;
  roundIdx: number;
  roundRestDuration: number;
  anyGroupUnilateral: boolean;
  isUnifiedSupersetMode: boolean;
  groupItems: SupersetGroupItem[];
  onToggleRound: (supersetId: string, roundIndex: number) => void;
  onToggleSetComplete: (exIdx: number, setIdx: number) => void;
  onChangeWeight: (exIdx: number, setIdx: number, val: string) => void;
  onChangeReps: (exIdx: number, setIdx: number, val: string) => void;
  onCycleSetType: (exIdx: number, setIdx: number) => void;
  onCycleRir: (exIdx: number, setIdx: number) => void;
}

function SupersetRoundCard({
  supersetId,
  letter,
  roundIdx,
  roundRestDuration,
  anyGroupUnilateral,
  isUnifiedSupersetMode,
  groupItems,
  onToggleRound,
  onToggleSetComplete,
  onChangeWeight,
  onChangeReps,
  onCycleSetType,
  onCycleRir,
}: SupersetRoundCardProps) {
  const roundNumber = roundIdx + 1;
  const roundExercises = groupItems.filter((item) => Boolean(item.ex.sets[roundIdx]));
  const roundSlots = roundExercises
    .map((item) => item.ex.sets[roundIdx])
    .filter((s): s is ActiveWorkoutSet => Boolean(s));
  const isRoundComplete = isUnifiedSupersetMode
    ? isUnifiedSupersetRoundComplete(roundSlots)
    : roundExercises.length > 0 &&
      roundExercises.every((item) => Boolean(item.ex.sets[roundIdx]?.is_completed));

  return (
    <View
      className={`p-3.5 rounded-2xl border mb-4 ${
        isRoundComplete
          ? 'bg-emerald-950/20 border-emerald-500/30'
          : 'bg-slate-900 border-slate-800'
      }`}
    >
      {/* Round Header Bar */}
      <View className="flex-row justify-between items-center mb-3 pb-2 border-b border-slate-800/80">
        <View className="flex-row items-center">
          <View
            className={`w-6 h-6 rounded-full items-center justify-center mr-2 ${
              isRoundComplete ? 'bg-emerald-500/20' : 'bg-indigo-600/30'
            }`}
          >
            <Text
              className={`font-black text-xs ${
                isRoundComplete ? 'text-emerald-400' : 'text-indigo-300'
              }`}
            >
              {roundNumber}
            </Text>
          </View>
          <Text className="text-white font-extrabold text-sm tracking-wide">
            ROUND {roundNumber}
          </Text>
        </View>

        {isRoundComplete ? (
          <View className="bg-emerald-500/20 px-2.5 py-0.5 rounded-full border border-emerald-500/30 flex-row items-center">
            <CheckCircle2 color="#34d399" size={12} className="mr-1" />
            <Text className="text-emerald-300 text-[11px] font-bold">Round Completed</Text>
          </View>
        ) : (
          <View className="bg-slate-800 px-2.5 py-0.5 rounded-full border border-slate-700">
            <Text className="text-slate-400 text-[11px] font-medium">In Progress</Text>
          </View>
        )}
      </View>

      {isUnifiedSupersetMode ? (
        <>
          {/* Compact Column Subheaders for Unified Single-Check Mode */}
          <View className="flex-row items-center mb-1.5">
            <View className="flex-1 flex-row items-center px-2.5 gap-1.5">
              <Text className="flex-1 text-slate-500 text-[10px] font-bold text-center uppercase tracking-wider">
                {anyGroupUnilateral ? 'Load (ea)' : 'Load'}
              </Text>
              <Text className="flex-1 text-slate-500 text-[10px] font-bold text-center uppercase tracking-wider">
                Reps
              </Text>
              <Text className="w-11 text-slate-500 text-[10px] font-bold text-center uppercase tracking-wider">
                RIR
              </Text>
            </View>
            <View className="w-[52px] ml-2 items-center">
              <Text className="text-slate-500 text-[10px] font-bold uppercase tracking-wider">
                Round
              </Text>
            </View>
          </View>

          {/* Tightly Stacked Exercise Slots + One Tall Round Check Button */}
          <View className="flex-row items-stretch">
            <View
              className={`flex-1 rounded-xl border overflow-hidden ${
                isRoundComplete
                  ? 'bg-emerald-950/25 border-emerald-500/40'
                  : 'bg-slate-800/70 border-slate-700/60'
              }`}
            >
              {roundExercises.map((item, subIdx) => {
                const groupEx = item.ex;
                const originalExIdx = item.originalIndex;
                const setData = groupEx.sets[roundIdx];
                if (!setData) return null;

                const tag = item.slotTag;
                const activeSetType: SetType = setData.set_type || 'normal';
                const typeBadgeMeta = getSetTypeBadgeMeta(activeSetType, tag);
                const tagDisplayLabel =
                  activeSetType === 'normal' ? tag : `${typeBadgeMeta.label}•${tag}`;
                const prevSummary = setData.prev_performance || groupEx.prev_performance || '—';
                const isSlotSkipped = isRoundComplete && !setData.is_completed;
                const isSlotWarmup = activeSetType === 'warmup';

                return (
                  <View key={`ex_${originalExIdx}_set_${roundIdx}`}>
                    {subIdx > 0 && (
                      <View className="border-t border-indigo-500/25 bg-indigo-950/35 px-2.5 py-1 flex-row items-center justify-center">
                        <ArrowDown color="#818cf8" size={10} className="mr-1" />
                        <Text className="text-indigo-300 text-[9px] font-bold uppercase tracking-wider">
                          Paired • {tag}
                        </Text>
                      </View>
                    )}
                    <View
                      className={`px-2.5 py-2 ${
                        isSlotWarmup
                          ? isRoundComplete
                            ? 'bg-amber-950/20'
                            : 'bg-amber-950/10'
                          : ''
                      } ${isSlotSkipped ? 'opacity-50' : ''}`}
                    >
                      {/* Slot Header: Set Type Tag, Exercise Title, Set #, EA Badge, PREVIOUS */}
                      <View className="flex-row items-center justify-between mb-1.5">
                        <View className="flex-row items-center flex-1 mr-2 min-w-0">
                          <TouchableOpacity
                            onPress={() => onCycleSetType(originalExIdx, roundIdx)}
                            activeOpacity={0.7}
                            className={`px-1.5 py-0.5 rounded mr-1.5 ${
                              activeSetType === 'normal'
                                ? 'bg-indigo-500/30 border border-indigo-500/50'
                                : typeBadgeMeta.containerClass
                            }`}
                          >
                            <Text
                              className={`font-mono font-bold text-[10px] ${
                                activeSetType === 'normal'
                                  ? 'text-indigo-300'
                                  : typeBadgeMeta.textClass
                              }`}
                            >
                              {tagDisplayLabel}
                            </Text>
                          </TouchableOpacity>
                          <Text
                            className="text-white font-bold text-xs flex-shrink"
                            numberOfLines={1}
                          >
                            {groupEx.name}
                          </Text>
                          <Text className="text-slate-400 text-[10px] font-semibold ml-1.5 shrink-0">
                            Set {roundNumber}
                          </Text>
                          {groupEx.is_unilateral && (
                            <View className="bg-cyan-500/20 px-1 py-0.5 rounded ml-1 border border-cyan-500/40 shrink-0">
                              <Text className="text-cyan-300 text-[8px] font-extrabold">EA</Text>
                            </View>
                          )}
                        </View>
                        <Text
                          className="text-slate-400 text-[10px] font-medium flex-shrink-0"
                          numberOfLines={1}
                        >
                          {prevSummary}
                        </Text>
                      </View>

                      {/* Slot Controls: Weight/BW, Reps, RIR */}
                      <View className="flex-row items-center gap-1.5">
                        <View className="flex-1 justify-center">
                          {groupEx.is_bodyweight_only ? (
                            <View className="h-9 rounded-lg bg-slate-900/60 border border-slate-700 items-center justify-center">
                              <Text className="text-slate-300 font-bold text-xs">BW</Text>
                            </View>
                          ) : (
                            <TextInput
                              className={`h-9 rounded-lg px-1.5 py-0 text-center font-bold text-sm border ${
                                isRoundComplete
                                  ? 'bg-emerald-900/20 text-emerald-300 border-emerald-700/50'
                                  : 'bg-slate-900 text-white border-slate-700'
                              }`}
                              style={{ textAlignVertical: 'center', includeFontPadding: false }}
                              keyboardType="numeric"
                              placeholder={groupEx.is_unilateral ? 'lbs ea' : 'lbs'}
                              placeholderTextColor="#475569"
                              value={setData.weight}
                              onChangeText={(v) => onChangeWeight(originalExIdx, roundIdx, v)}
                              editable={!isRoundComplete}
                              selectTextOnFocus
                            />
                          )}
                        </View>

                        <View className="flex-1 justify-center">
                          <TextInput
                            className={`h-9 rounded-lg px-1.5 py-0 text-center font-bold text-sm border ${
                              isRoundComplete
                                ? 'bg-emerald-900/20 text-emerald-300 border-emerald-700/50'
                                : 'bg-slate-900 text-white border-slate-700'
                            }`}
                            style={{ textAlignVertical: 'center', includeFontPadding: false }}
                            keyboardType="numeric"
                            placeholder="reps"
                            placeholderTextColor="#475569"
                            value={setData.reps}
                            onChangeText={(v) => onChangeReps(originalExIdx, roundIdx, v)}
                            editable={!isRoundComplete}
                            selectTextOnFocus
                          />
                        </View>

                        <View className="w-11 justify-center items-center">
                          <TouchableOpacity
                            onPress={() => onCycleRir(originalExIdx, roundIdx)}
                            activeOpacity={0.7}
                            className={`h-9 w-full rounded-lg items-center justify-center border ${
                              setData.rir !== null && setData.rir !== undefined
                                ? 'bg-indigo-500/20 border-indigo-500/40'
                                : 'bg-slate-900 border-slate-700'
                            }`}
                          >
                            <Text
                              className={`font-bold text-xs ${
                                setData.rir !== null && setData.rir !== undefined
                                  ? 'text-indigo-200'
                                  : 'text-slate-500'
                              }`}
                            >
                              {formatRirLabel(setData.rir)}
                            </Text>
                          </TouchableOpacity>
                        </View>
                      </View>
                    </View>
                  </View>
                );
              })}
            </View>

            {/* Unified Tall Thumb-Friendly Round Check Button */}
            <TouchableOpacity
              onPress={() => onToggleRound(supersetId, roundIdx)}
              activeOpacity={0.75}
              accessibilityRole="button"
              accessibilityLabel={`Complete Round ${roundNumber}`}
              className={`w-[52px] ml-2 self-stretch rounded-xl items-center justify-center border ${
                isRoundComplete
                  ? 'bg-emerald-500 border-emerald-400'
                  : 'bg-slate-800 border-slate-700'
              }`}
            >
              {isRoundComplete ? (
                <Check color="white" size={24} strokeWidth={3} />
              ) : (
                <View className="items-center justify-center">
                  <Check color="#64748b" size={20} strokeWidth={2.5} />
                  <Text className="text-slate-400 text-[9px] font-bold uppercase mt-1 tracking-wider">
                    Done
                  </Text>
                </View>
              )}
            </TouchableOpacity>
          </View>
        </>
      ) : (
        <>
          {/* Column Subheaders (Transition Breather Mode: supersetTransitionSeconds > 0) */}
          <View className="flex-row items-center px-1 mb-1.5">
            <Text className="flex-1 text-slate-500 text-[11px] font-bold uppercase tracking-wider">
              Exercise / Prev
            </Text>
            <Text className="w-16 text-slate-500 text-[11px] font-bold text-center uppercase tracking-wider">
              {anyGroupUnilateral ? 'Load (ea)' : 'Load'}
            </Text>
            <Text className="w-14 text-slate-500 text-[11px] font-bold text-center uppercase tracking-wider">
              Reps
            </Text>
            <Text className="w-10 text-slate-500 text-[11px] font-bold text-center uppercase tracking-wider">
              RIR
            </Text>
            <Text className="w-10 text-slate-500 text-[11px] font-bold text-right uppercase tracking-wider">
              Done
            </Text>
          </View>

          {/* Individual Exercise Rows within this Round */}
          {roundExercises.map((item, subIdx) => {
            const groupEx = item.ex;
            const originalExIdx = item.originalIndex;
            const setData = groupEx.sets[roundIdx];
            if (!setData) return null;

            const tag = item.slotTag;
            const isDone = setData.is_completed;
            const activeSetType: SetType = setData.set_type || 'normal';
            const typeBadgeMeta = getSetTypeBadgeMeta(activeSetType, tag);
            const tagDisplayLabel =
              activeSetType === 'normal' ? tag : `${typeBadgeMeta.label}•${tag}`;
            const prevSummary = setData.prev_performance || groupEx.prev_performance || '—';

            return (
              <View key={`ex_${originalExIdx}_set_${roundIdx}`}>
                <View
                  className={`py-2 px-2 rounded-xl border flex-row items-center ${
                    isDone
                      ? activeSetType === 'warmup'
                        ? 'bg-amber-950/20 border-amber-500/40'
                        : 'bg-emerald-950/30 border-emerald-500/40'
                      : activeSetType === 'warmup'
                      ? 'bg-slate-800/80 border-amber-500/30'
                      : 'bg-slate-800/80 border-slate-700/60'
                  }`}
                >
                  {/* Left Exercise Info & Tap-to-Cycle Type Tag */}
                  <View className="flex-1 mr-1.5 justify-center">
                    <View className="flex-row items-center mb-0.5">
                      <TouchableOpacity
                        onPress={() => onCycleSetType(originalExIdx, roundIdx)}
                        activeOpacity={0.7}
                        className={`px-1.5 py-0.5 rounded mr-1.5 ${
                          activeSetType === 'normal'
                            ? 'bg-indigo-500/30 border border-indigo-500/50'
                            : typeBadgeMeta.containerClass
                        }`}
                      >
                        <Text
                          className={`font-mono font-bold text-[10px] ${
                            activeSetType === 'normal'
                              ? 'text-indigo-300'
                              : typeBadgeMeta.textClass
                          }`}
                        >
                          {tagDisplayLabel}
                        </Text>
                      </TouchableOpacity>
                      <Text
                        className="text-white font-bold text-xs flex-shrink"
                        numberOfLines={1}
                      >
                        {groupEx.name}
                      </Text>
                      {groupEx.is_unilateral && (
                        <View className="bg-cyan-500/20 px-1 py-0.5 rounded ml-1 border border-cyan-500/40">
                          <Text className="text-cyan-300 text-[8px] font-extrabold">EA</Text>
                        </View>
                      )}
                    </View>
                    <Text className="text-slate-400 text-[11px] pl-0.5" numberOfLines={1}>
                      Set {roundNumber} • {prevSummary}
                    </Text>
                  </View>

                  {/* Weight Input */}
                  <View className="w-16 px-0.5 justify-center">
                    {groupEx.is_bodyweight_only ? (
                      <View className="h-10 rounded-xl bg-slate-900/60 border border-slate-700 items-center justify-center">
                        <Text className="text-slate-300 font-bold text-xs">BW</Text>
                      </View>
                    ) : (
                      <TextInput
                        className={`h-10 rounded-xl px-1 py-0 text-center font-bold text-sm border ${
                          isDone
                            ? 'bg-emerald-900/20 text-emerald-300 border-emerald-700/50'
                            : 'bg-slate-900 text-white border-slate-700'
                        }`}
                        style={{ textAlignVertical: 'center', includeFontPadding: false }}
                        keyboardType="numeric"
                        placeholder={groupEx.is_unilateral ? 'lbs ea' : 'lbs'}
                        placeholderTextColor="#475569"
                        value={setData.weight}
                        onChangeText={(v) => onChangeWeight(originalExIdx, roundIdx, v)}
                        editable={!isDone}
                        selectTextOnFocus
                      />
                    )}
                  </View>

                  {/* Reps Input */}
                  <View className="w-14 px-0.5 justify-center">
                    <TextInput
                      className={`h-10 rounded-xl px-1 py-0 text-center font-bold text-sm border ${
                        isDone
                          ? 'bg-emerald-900/20 text-emerald-300 border-emerald-700/50'
                          : 'bg-slate-900 text-white border-slate-700'
                      }`}
                      style={{ textAlignVertical: 'center', includeFontPadding: false }}
                      keyboardType="numeric"
                      placeholder="reps"
                      placeholderTextColor="#475569"
                      value={setData.reps}
                      onChangeText={(v) => onChangeReps(originalExIdx, roundIdx, v)}
                      editable={!isDone}
                      selectTextOnFocus
                    />
                  </View>

                  {/* Tap-to-Cycle RIR Pill */}
                  <View className="w-10 px-0.5 justify-center items-center">
                    <TouchableOpacity
                      onPress={() => onCycleRir(originalExIdx, roundIdx)}
                      activeOpacity={0.7}
                      className={`h-10 w-full rounded-xl items-center justify-center border ${
                        setData.rir !== null && setData.rir !== undefined
                          ? 'bg-indigo-500/20 border-indigo-500/40'
                          : 'bg-slate-900 border-slate-700'
                      }`}
                    >
                      <Text
                        className={`font-bold text-xs ${
                          setData.rir !== null && setData.rir !== undefined
                            ? 'text-indigo-200'
                            : 'text-slate-500'
                        }`}
                      >
                        {formatRirLabel(setData.rir)}
                      </Text>
                    </TouchableOpacity>
                  </View>

                  {/* Done Toggle Button */}
                  <View className="w-10 items-end justify-center pl-0.5">
                    <TouchableOpacity
                      onPress={() => onToggleSetComplete(originalExIdx, roundIdx)}
                      className={`w-9 h-9 rounded-xl items-center justify-center border ${
                        isDone
                          ? 'bg-emerald-500 border-emerald-400'
                          : 'bg-slate-900 border-slate-700'
                      }`}
                    >
                      {isDone ? (
                        <Check color="white" size={18} strokeWidth={3} />
                      ) : (
                        <View className="w-2.5 h-2.5 rounded-sm bg-slate-600" />
                      )}
                    </TouchableOpacity>
                  </View>
                </View>

                {/* Connector arrow between exercises inside the same round */}
                {subIdx < roundExercises.length - 1 && (
                  <View className="items-center my-1.5 flex-row justify-center">
                    <View className="h-[1px] bg-indigo-500/20 flex-1 mr-2" />
                    <View className="bg-indigo-950 px-2 py-0.5 rounded-full border border-indigo-500/30 flex-row items-center">
                      <ArrowDown color="#818cf8" size={10} className="mr-1" />
                      <Text className="text-indigo-300 text-[9px] font-bold uppercase tracking-wider">
                        Superset Next
                      </Text>
                    </View>
                    <View className="h-[1px] bg-indigo-500/20 flex-1 ml-2" />
                  </View>
                )}
              </View>
            );
          })}
        </>
      )}

      {/* Round Completion / Recovery status footer */}
      {isRoundComplete && (
        <View className="mt-2.5 pt-2 border-t border-emerald-500/20 flex-row items-center justify-between">
          <View className="flex-row items-center">
            <CheckCircle2 color="#34d399" size={13} className="mr-1.5" />
            <Text className="text-emerald-300 text-xs font-semibold">
              Round {roundNumber} Completed
            </Text>
          </View>
          <Text className="text-emerald-400 text-[11px] font-mono font-medium">
            {roundRestDuration}s Recovery
          </Text>
        </View>
      )}
    </View>
  );
}

export default function ActiveWorkoutScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [loading, setLoading] = useState(true);
  const [, setClockTick] = useState(0);
  const [timerSeconds, setTimerSeconds] = useState<number | null>(null);
  const didInitRef = useRef(false);

  const [swapTargetIndex, setSwapTargetIndex] = useState<number | null>(null);
  const [swapSearch, setSwapSearch] = useState('');
  const [swapping, setSwapping] = useState(false);

  const draft = useActiveWorkoutStore((s) => s.draft);
  const hasHydrated = useActiveWorkoutStore((s) => s._hasHydrated);
  const initializeDraft = useActiveWorkoutStore((s) => s.initializeDraft);
  const patchDraft = useActiveWorkoutStore((s) => s.patchDraft);
  const updateWorkoutExercises = useActiveWorkoutStore((s) => s.updateWorkoutExercises);
  const setRestTimer = useActiveWorkoutStore((s) => s.setRestTimer);
  const markPendingSync = useActiveWorkoutStore((s) => s.markPendingSync);
  const clearActiveWorkout = useActiveWorkoutStore((s) => s.clearActiveWorkout);

  const defaultRestSeconds = usePreferencesStore((s) => s.defaultRestSeconds);
  const lockRestTimerToDefault = usePreferencesStore((s) => s.lockRestTimerToDefault);
  const supersetTransitionSeconds = usePreferencesStore((s) => s.supersetTransitionSeconds);
  const hapticsEnabled = usePreferencesStore((s) => s.hapticsEnabled);
  const filterByMyGym = usePreferencesStore((s) => s.filterByMyGym);
  const allowedEquipment = usePreferencesStore((s) => s.allowedEquipment);
  const maxDumbbellWeightLbs = usePreferencesStore((s) => s.maxDumbbellWeightLbs);

  const [swapEquipmentFilter, setSwapEquipmentFilter] = useState<EquipmentFilterMode>(
    filterByMyGym ? 'my_gym' : 'all'
  );

  useEffect(() => {
    setSwapEquipmentFilter(filterByMyGym ? 'my_gym' : 'all');
  }, [filterByMyGym]);

  const myGymChipLabel =
    allowedEquipment.length === 2 &&
    allowedEquipment.includes('dumbbell') &&
    allowedEquipment.includes('bodyweight')
      ? 'My Gym (DB + BW)'
      : 'My Gym';

  const getEffectiveRestSeconds = (exRest?: number): number =>
    lockRestTimerToDefault
      ? defaultRestSeconds || 60
      : exRest || defaultRestSeconds || 60;

  const { exercises: catalogExercises, loading: catalogLoading, refetch: refreshCatalog } = useExercises();

  const catalogById = useMemo(
    () => new Map(catalogExercises.map((c) => [c.id, c])),
    [catalogExercises]
  );

  const filteredSwapExercises = useMemo(() => {
    const q = swapSearch.trim().toLowerCase();
    return catalogExercises.filter((ex) => {
      if (!matchesEquipmentFilter(ex, swapEquipmentFilter, allowedEquipment)) {
        return false;
      }
      if (!q) return true;
      const eqLabel = EQUIPMENT_LABELS[resolveExerciseEquipment(ex)].toLowerCase();
      const nameMatch = ex.name.toLowerCase().includes(q) || eqLabel.includes(q);
      const muscleMatch = ex.exercise_muscle_groups?.some((m) => {
        const raw = m.muscle_group.toLowerCase();
        const norm = String(normalizeMuscleGroup(m.muscle_group)).toLowerCase();
        return raw.includes(q) || norm.includes(q);
      });
      return nameMatch || muscleMatch;
    });
  }, [catalogExercises, swapSearch, swapEquipmentFilter, allowedEquipment]);

  useEffect(() => {
    if (!draft || draft.syncStatus !== 'in_progress' || catalogExercises.length === 0) return;
    const needsBackfill = draft.workoutExercises.some(
      (ex) => !ex.equipment || ex.is_unilateral === undefined
    );
    if (!needsBackfill) return;
    const byId = new Map(catalogExercises.map((c) => [c.id, c]));
    updateWorkoutExercises((prev) =>
      prev.map((ex) => {
        if (ex.equipment && ex.is_unilateral !== undefined) return ex;
        const match = byId.get(ex.exercise_id);
        return {
          ...ex,
          equipment: ex.equipment || resolveExerciseEquipment(match || ex),
          is_unilateral:
            ex.is_unilateral !== undefined
              ? ex.is_unilateral
              : Boolean(match?.is_unilateral),
        };
      })
    );
  }, [draft, catalogExercises, updateWorkoutExercises]);

  const workoutExercises = draft?.workoutExercises ?? [];
  const restTimerEndTimestamp = draft?.restTimerEndTimestamp ?? null;
  const restTimerTotalSeconds = draft?.restTimerTotalSeconds ?? null;
  const restTimerLabel = draft?.restTimerLabel ?? null;
  const startedAtTimestamp = draft?.startedAtTimestamp ?? Date.now();
  const routineName = draft?.routineName || 'Routine';
  const dayNumber = draft?.dayNumber || 1;
  const activeDayName = draft?.dayName || `Day ${dayNumber}`;
  const cycleNumber = draft?.cycleNumber || 1;
  const cyclesPerRoutine = draft?.cyclesPerRoutine || 4;
  const targetCycleRIR = getTargetRIR(cycleNumber);

  // 1. Keep screen awake while workout is open (Expo SDK 57 API + safe web guard)
  useEffect(() => {
    let isMounted = true;

    const enableKeepAwake = async () => {
      try {
        const available = await KeepAwake.isAvailableAsync();
        if (available && isMounted) {
          await KeepAwake.activateKeepAwakeAsync(KEEP_AWAKE_TAG);
        }
      } catch {
        // Ignore WakeLock errors on unsupported browsers or hidden tabs
      }
    };

    enableKeepAwake();

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        enableKeepAwake();
      }
    });

    return () => {
      isMounted = false;
      appStateSub.remove();
      KeepAwake.deactivateKeepAwake(KEEP_AWAKE_TAG).catch(() => {});
    };
  }, []);

  // 2. Wall-clock countdown timer + foreground AppState reconciliation (zero drift)
  useEffect(() => {
    if (!restTimerEndTimestamp) {
      setTimerSeconds(null);
      return;
    }

    const syncTimer = (): boolean => {
      const now = Date.now();
      const remaining = Math.max(0, Math.ceil((restTimerEndTimestamp - now) / 1000));
      setTimerSeconds(remaining);

      if (remaining === 0) {
        const expiredAgoMs = now - restTimerEndTimestamp;
        setRestTimer(null, null);
        if (hapticsEnabled && expiredAgoMs < 5000) {
          try {
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          } catch {}
        }
        return true;
      }
      return false;
    };

    if (syncTimer()) {
      return;
    }

    const intervalId = setInterval(() => {
      if (syncTimer()) {
        clearInterval(intervalId);
      }
    }, 500);

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        syncTimer();
      }
    });

    return () => {
      clearInterval(intervalId);
      appStateSub.remove();
    };
  }, [restTimerEndTimestamp, hapticsEnabled, setRestTimer]);

  // 3. Periodic UI refresh for live elapsed density indicator
  useEffect(() => {
    const id = setInterval(() => {
      setClockTick((t) => t + 1);
    }, 15000);
    return () => clearInterval(id);
  }, []);

  // 4. Hydrate from AsyncStorage draft or initialize from active routine
  useEffect(() => {
    if (!hasHydrated || didInitRef.current) return;
    didInitRef.current = true;
    loadActiveWorkout();
  }, [hasHydrated]);

  const loadActiveWorkout = async () => {
    setLoading(true);
    const {
      data: { session },
    } = await supabase.auth.getSession();
    const userId = session?.user?.id;

    if (!userId) {
      Alert.alert('Auth Required', 'Please log in to start a workout.');
      setLoading(false);
      router.back();
      return;
    }

    // Resume or recover persisted draft belonging to the signed-in user
    const existingDraft = useActiveWorkoutStore.getState().draft;
    if (existingDraft && existingDraft.userId === userId) {
      if (existingDraft.syncStatus === 'pending_sync') {
        setLoading(false);
        router.replace('/workout/complete');
        return;
      }
      if (existingDraft.syncStatus === 'in_progress') {
        const hasCompletedSets = existingDraft.workoutExercises.some((ex) =>
          ex.sets.some((s) => s.is_completed)
        );
        const hasSwappedExercises = existingDraft.workoutExercises.some((ex) => ex.is_swapped);
        let shouldResumeExisting = true;

        if (!hasCompletedSets) {
          try {
            const { data: latestRoutines, error: latestRErr } = await supabase
              .from('routines')
              .select('*, routine_days(*, routine_exercises(*, exercises(*)))')
              .eq('user_id', userId)
              .eq('status', 'active')
              .limit(1);

            if (!latestRErr && latestRoutines && latestRoutines.length > 0) {
              const activeR = latestRoutines[0];
              if (activeR.id !== existingDraft.routineId) {
                shouldResumeExisting = false;
              } else {
                const latestDay = existingDraft.routineDayId
                  ? activeR.routine_days?.find((d: any) => d.id === existingDraft.routineDayId)
                  : activeR.routine_days?.find(
                      (d: any) => d.day_number === existingDraft.dayNumber
                    );

                if (!latestDay) {
                  shouldResumeExisting = false;
                } else if (Array.isArray(latestDay.routine_exercises)) {
                  const rawLatest = [...latestDay.routine_exercises].sort(
                    (a: any, b: any) => (a.order_index || 0) - (b.order_index || 0)
                  );

                  const usedDraftIndices = new Set<number>();
                  const matchedPairs: Array<{ re: any; draftEx: ActiveWorkoutExercise }> = [];

                  let isExactExerciseSetMatch =
                    !hasSwappedExercises &&
                    rawLatest.length === existingDraft.workoutExercises.length;

                  if (isExactExerciseSetMatch) {
                    for (const re of rawLatest) {
                      const reExId = re.exercise_id || re.exercises?.id;
                      let matchIdx = existingDraft.workoutExercises.findIndex(
                        (de, idx) =>
                          !usedDraftIndices.has(idx) && de.routine_exercise_id === re.id
                      );
                      if (matchIdx === -1) {
                        matchIdx = existingDraft.workoutExercises.findIndex(
                          (de, idx) => !usedDraftIndices.has(idx) && de.exercise_id === reExId
                        );
                      }
                      if (matchIdx === -1) {
                        isExactExerciseSetMatch = false;
                        break;
                      }
                      usedDraftIndices.add(matchIdx);
                      matchedPairs.push({
                        re,
                        draftEx: existingDraft.workoutExercises[matchIdx],
                      });
                    }
                  }

                  let finalExercises: ActiveWorkoutExercise[];
                  if (isExactExerciseSetMatch) {
                    const reconciled = matchedPairs.map(({ re, draftEx }) => {
                      const desiredSets = Math.max(1, Number(re.planned_sets) || 3);
                      let nextSets = draftEx.sets.map((s, idx) => ({
                        ...s,
                        set_number: idx + 1,
                      }));

                      if (nextSets.length > desiredSets) {
                        nextSets = nextSets.slice(0, desiredSets);
                      } else if (nextSets.length < desiredSets) {
                        const templateSet = nextSets[nextSets.length - 1];
                        for (let k = nextSets.length + 1; k <= desiredSets; k++) {
                          nextSets.push({
                            set_number: k,
                            weight: templateSet?.weight ?? draftEx.next_target_weight ?? '0',
                            reps: templateSet?.reps ?? draftEx.next_target_reps ?? '10',
                            prev_performance:
                              templateSet?.prev_performance ?? draftEx.prev_performance ?? '—',
                            is_completed: false,
                            set_type: 'normal',
                            rir: null,
                          });
                        }
                      }

                      const cleanMin =
                        re.target_rep_min ?? re.target_reps ?? draftEx.target_rep_min ?? null;
                      const cleanMax =
                        re.target_rep_max ?? re.target_reps ?? draftEx.target_rep_max ?? null;

                      return {
                        ...draftEx,
                        routine_exercise_id: re.id || draftEx.routine_exercise_id,
                        superset_id: re.superset_id || null,
                        superset_order: Number(re.superset_order) || 1,
                        target_rep_min: cleanMin,
                        target_rep_max: cleanMax,
                        sets: nextSets,
                      };
                    });
                    finalExercises = normalizeWorkoutSupersetGrouping(reconciled);
                  } else {
                    const latestExIds = rawLatest
                      .map((re: any) => re.exercise_id || re.exercises?.id)
                      .filter(Boolean);
                    const latestHistoryMap = await fetchExerciseHistoryMap(userId, latestExIds);
                    finalExercises = buildWorkoutExercisesFromRoutineRows(
                      rawLatest,
                      latestHistoryMap,
                      usePreferencesStore.getState()
                    );
                  }

                  patchDraft({
                    routineName: activeR.name || existingDraft.routineName,
                    daysInSplit: activeR.days_in_split || existingDraft.daysInSplit,
                    cyclesPerRoutine:
                      activeR.cycles_per_routine || existingDraft.cyclesPerRoutine,
                    routineDayId: latestDay.id || existingDraft.routineDayId,
                    dayName: latestDay.name || existingDraft.dayName,
                    workoutExercises: finalExercises,
                  });
                }
              }
            }
          } catch (refreshErr) {
            console.warn('Unstarted draft superset refresh skipped:', refreshErr);
          }
        }

        if (shouldResumeExisting) {
          setLoading(false);
          return;
        }
      }
    }

    // 1. Fetch active routine
    const { data: routines, error: rErr } = await supabase
      .from('routines')
      .select('*, routine_days(*, routine_exercises(*, exercises(*)))')
      .eq('user_id', userId)
      .eq('status', 'active')
      .limit(1);

    if (rErr || !routines || routines.length === 0) {
      Alert.alert('No Active Routine', 'Please create and activate a routine first!');
      setLoading(false);
      router.back();
      return;
    }

    const routine = routines[0];
    const currentDayNum = routine.current_day || 1;
    const routineDay =
      routine.routine_days?.find((d: any) => d.day_number === currentDayNum) ||
      routine.routine_days?.[0];

    if (!routineDay) {
      Alert.alert('Split Day Missing', 'Could not find exercises for the active routine day.');
      setLoading(false);
      router.back();
      return;
    }

    const rawExercises = routineDay.routine_exercises || [];
    rawExercises.sort((a: any, b: any) => (a.order_index || 0) - (b.order_index || 0));

    const exerciseIds = rawExercises
      .map((re: any) => re.exercise_id || re.exercises?.id)
      .filter(Boolean);

    const exerciseHistoryMap = await fetchExerciseHistoryMap(userId, exerciseIds);
    const prefsSnapshot = usePreferencesStore.getState();
    const items = buildWorkoutExercisesFromRoutineRows(
      rawExercises,
      exerciseHistoryMap,
      prefsSnapshot
    );

    initializeDraft({
      userId,
      routineId: routine.id,
      routineName: routine.name || 'Routine',
      routineDayId: routineDay.id || null,
      dayNumber: currentDayNum,
      dayName: routineDay.name || `Day ${currentDayNum}`,
      cycleNumber: routine.current_cycle || 1,
      daysInSplit: routine.days_in_split || 3,
      cyclesPerRoutine: routine.cycles_per_routine || 4,
      startedAtTimestamp: Date.now(),
      durationSeconds: 0,
      workoutExercises: items,
      restTimerEndTimestamp: null,
      restTimerTotalSeconds: null,
      restTimerLabel: null,
      syncStatus: 'in_progress',
      savedSessionId: null,
    });

    setLoading(false);
  };

  // Toggle Set Complete & Trigger Smart Rest / Superset Transition Breather Timer
  const handleToggleSetComplete = (exIdx: number, setIdx: number) => {
    const targetEx = workoutExercises[exIdx];
    if (!targetEx || !targetEx.sets[setIdx]) return;

    const willBeCompleted = !targetEx.sets[setIdx].is_completed;
    let durationToSet: number | null = null;
    let timerLabelToSet: string = 'Rest Timer';
    let cancelTimer = false;

    if (willBeCompleted) {
      if (targetEx.superset_id && hapticsEnabled) {
        try {
          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
        } catch {}
      }

      if (targetEx.superset_id) {
        const supersetGroup = workoutExercises.filter((e) => e.superset_id === targetEx.superset_id);
        const roundGroup = supersetGroup.filter((e) => Boolean(e.sets[setIdx]));
        const isRoundComplete =
          roundGroup.length > 0 &&
          roundGroup.every((e) =>
            e === targetEx ? true : Boolean(e.sets[setIdx]?.is_completed)
          );

        if (isRoundComplete) {
          durationToSet = lockRestTimerToDefault
            ? defaultRestSeconds || 60
            : Math.max(
                ...roundGroup.map((e) =>
                  getEffectiveRestSeconds(e.default_rest_timer_seconds)
                )
              );
          timerLabelToSet = 'Rest Timer';
        } else if (supersetTransitionSeconds > 0) {
          durationToSet = supersetTransitionSeconds;
          timerLabelToSet = 'Transition • Next Lift';
        } else {
          cancelTimer = true;
        }
      } else {
        durationToSet = getEffectiveRestSeconds(targetEx.default_rest_timer_seconds);
        timerLabelToSet = 'Rest Timer';
      }
    }

    updateWorkoutExercises((prev) => {
      return prev.map((ex, i) => {
        if (i !== exIdx) return ex;

        const nextSets = ex.sets.map((s, si) =>
          si === setIdx ? { ...s, is_completed: willBeCompleted } : s
        );

        const nextTargets = recomputeAutoTargets(ex, nextSets, maxDumbbellWeightLbs);

        return {
          ...ex,
          sets: nextSets,
          ...nextTargets,
        };
      });
    });

    if (durationToSet !== null) {
      setRestTimer(Date.now() + durationToSet * 1000, durationToSet, timerLabelToSet);
    } else if (cancelTimer) {
      setRestTimer(null, null, null);
    }
  };

  // Atomic batched toggle for unified single-check superset rounds (supersetTransitionSeconds === 0)
  const handleToggleSupersetRound = (supersetId: string, roundIndex: number) => {
    const latestExercises =
      useActiveWorkoutStore.getState().draft?.workoutExercises ?? workoutExercises;
    const groupExercises = latestExercises.filter(
      (ex) => ex.superset_id === supersetId && Boolean(ex.sets[roundIndex])
    );
    if (groupExercises.length === 0) return;

    const slotsInRound = groupExercises.map((ex) => ex.sets[roundIndex]);
    const isCurrentlyCompleted = isUnifiedSupersetRoundComplete(slotsInRound);

    if (isCurrentlyCompleted) {
      updateWorkoutExercises((prev) =>
        prev.map((ex) => {
          if (ex.superset_id !== supersetId || !ex.sets[roundIndex]) return ex;

          const nextSets = ex.sets.map((s, si) =>
            si === roundIndex ? { ...s, is_completed: false } : s
          );
          const nextTargets = recomputeAutoTargets(ex, nextSets, maxDumbbellWeightLbs);

          return {
            ...ex,
            sets: nextSets,
            ...nextTargets,
          };
        })
      );
      return;
    }

    const hasAnyPositiveReps = slotsInRound.some((s) => (parseInt(s.reps, 10) || 0) > 0);

    updateWorkoutExercises((prev) =>
      prev.map((ex) => {
        if (ex.superset_id !== supersetId || !ex.sets[roundIndex]) return ex;

        const targetSet = ex.sets[roundIndex];
        const parsedReps = parseInt(targetSet.reps, 10) || 0;
        const shouldCompleteSlot = hasAnyPositiveReps ? parsedReps > 0 : true;
        const isNewlyCompletedWorking =
          shouldCompleteSlot &&
          !targetSet.is_completed &&
          (targetSet.set_type || 'normal') !== 'warmup';
        const firstWorkingIdx = ex.sets.findIndex(
          (s) => (s.set_type || 'normal') !== 'warmup'
        );
        const shouldCloneDown =
          isNewlyCompletedWorking &&
          firstWorkingIdx !== -1 &&
          roundIndex === firstWorkingIdx;

        const nextSets = ex.sets.map((s, si) => {
          if (si === roundIndex) {
            return { ...s, is_completed: shouldCompleteSlot };
          }
          if (
            shouldCloneDown &&
            si > firstWorkingIdx &&
            !s.is_completed &&
            (s.set_type || 'normal') !== 'warmup'
          ) {
            return {
              ...s,
              weight: targetSet.weight,
              reps: targetSet.reps,
            };
          }
          return s;
        });

        const nextTargets = recomputeAutoTargets(ex, nextSets, maxDumbbellWeightLbs);

        return {
          ...ex,
          sets: nextSets,
          ...nextTargets,
        };
      })
    );

    if (hapticsEnabled) {
      try {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
      } catch {}
    }

    const durationToSet = lockRestTimerToDefault
      ? defaultRestSeconds || 60
      : Math.max(
          ...groupExercises.map((e) =>
            getEffectiveRestSeconds(e.default_rest_timer_seconds)
          )
        );
    setRestTimer(Date.now() + durationToSet * 1000, durationToSet, 'Rest Timer');
  };

  // Guardrail #1: Auto-clone from the first working set (never overwrite working sets from warmup edits)
  const handleChangeWeight = (exIdx: number, setIdx: number, val: string) => {
    updateWorkoutExercises((prev) => {
      return prev.map((ex, i) => {
        if (i !== exIdx) return ex;

        const editedType = ex.sets[setIdx]?.set_type || 'normal';
        const isEditingWarmup = editedType === 'warmup';
        const firstWorkingIdx = ex.sets.findIndex((s) => (s.set_type || 'normal') !== 'warmup');
        const shouldCloneDown =
          !isEditingWarmup && firstWorkingIdx !== -1 && setIdx === firstWorkingIdx;

        const nextSets = ex.sets.map((s, si) => {
          if (si === setIdx) {
            return { ...s, weight: val };
          }
          if (
            shouldCloneDown &&
            si > firstWorkingIdx &&
            !s.is_completed &&
            (s.set_type || 'normal') !== 'warmup'
          ) {
            return { ...s, weight: val };
          }
          return s;
        });

        const nextTargets = isEditingWarmup
          ? {
              next_target_weight: ex.next_target_weight,
              next_target_reps: ex.next_target_reps || '',
            }
          : recomputeAutoTargets(
              ex,
              nextSets,
              maxDumbbellWeightLbs,
              shouldCloneDown ? { clonedWeight: val } : undefined
            );

        return {
          ...ex,
          sets: nextSets,
          ...nextTargets,
        };
      });
    });
  };

  const handleChangeReps = (exIdx: number, setIdx: number, val: string) => {
    updateWorkoutExercises((prev) => {
      return prev.map((ex, i) => {
        if (i !== exIdx) return ex;

        const editedType = ex.sets[setIdx]?.set_type || 'normal';
        const isEditingWarmup = editedType === 'warmup';
        const firstWorkingIdx = ex.sets.findIndex((s) => (s.set_type || 'normal') !== 'warmup');
        const shouldCloneDown =
          !isEditingWarmup && firstWorkingIdx !== -1 && setIdx === firstWorkingIdx;

        const nextSets = ex.sets.map((s, si) => {
          if (si === setIdx) {
            return { ...s, reps: val };
          }
          if (
            shouldCloneDown &&
            si > firstWorkingIdx &&
            !s.is_completed &&
            (s.set_type || 'normal') !== 'warmup'
          ) {
            return { ...s, reps: val };
          }
          return s;
        });

        const nextTargets = isEditingWarmup
          ? {
              next_target_weight: ex.next_target_weight,
              next_target_reps: ex.next_target_reps || '',
            }
          : recomputeAutoTargets(
              ex,
              nextSets,
              maxDumbbellWeightLbs,
              shouldCloneDown ? { clonedReps: val } : undefined
            );

        return {
          ...ex,
          sets: nextSets,
          ...nextTargets,
        };
      });
    });
  };

  const handleCycleSetType = (exIdx: number, setIdx: number) => {
    updateWorkoutExercises((prev) => {
      return prev.map((ex, i) => {
        if (i !== exIdx) return ex;

        const nextSets = ex.sets.map((s, si) =>
          si === setIdx ? { ...s, set_type: cycleSetTypeValue(s.set_type) } : s
        );

        const nextTargets = recomputeAutoTargets(ex, nextSets, maxDumbbellWeightLbs);

        return {
          ...ex,
          sets: nextSets,
          ...nextTargets,
        };
      });
    });
  };

  const handleCycleRir = (exIdx: number, setIdx: number) => {
    updateWorkoutExercises((prev) => {
      return prev.map((ex, i) => {
        if (i !== exIdx) return ex;
        return {
          ...ex,
          sets: ex.sets.map((s, si) =>
            si === setIdx ? { ...s, rir: cycleRirValue(s.rir) } : s
          ),
        };
      });
    });
  };

  const handleChangeNextTarget = (exIdx: number, val: string) => {
    updateWorkoutExercises((prev) => {
      return prev.map((ex, i) => {
        if (i !== exIdx) return ex;
        return {
          ...ex,
          next_target_weight: val,
          is_target_weight_manually_edited: true,
        };
      });
    });
  };

  const handleChangeNextTargetReps = (exIdx: number, val: string) => {
    const cleanVal = val.replace(/[^0-9]/g, '');
    updateWorkoutExercises((prev) => {
      return prev.map((ex, i) => {
        if (i !== exIdx) return ex;
        return {
          ...ex,
          next_target_reps: cleanVal,
          is_target_reps_manually_edited: true,
        };
      });
    });
  };

  // Add extra set to exercise
  const handleAddSet = (exIdx: number) => {
    updateWorkoutExercises((prev) => {
      return prev.map((ex, i) => {
        if (i !== exIdx) return ex;
        const currentSets = ex.sets;
        const lastWorkingSet =
          [...currentSets].reverse().find((s) => (s.set_type || 'normal') !== 'warmup') ||
          currentSets[currentSets.length - 1];
        const newSetNumber = currentSets.length + 1;

        return {
          ...ex,
          sets: [
            ...currentSets,
            {
              set_number: newSetNumber,
              weight: lastWorkingSet
                ? lastWorkingSet.weight
                : ex.is_bodyweight_only
                ? '0'
                : String(getDefaultStartingWeight(ex, maxDumbbellWeightLbs)),
              reps: lastWorkingSet ? lastWorkingSet.reps : '10',
              prev_performance: ex.prev_performance || '—',
              is_completed: false,
              set_type: 'normal',
              rir: null,
            },
          ],
        };
      });
    });
  };

  // Delete trailing uncompleted set on standalone cards (when >1 set)
  const handleRemoveTrailingSet = (exIdx: number) => {
    updateWorkoutExercises((prev) => {
      return prev.map((ex, i) => {
        if (i !== exIdx || ex.sets.length <= 1) return ex;
        const lastSet = ex.sets[ex.sets.length - 1];
        if (lastSet.is_completed) return ex;
        return {
          ...ex,
          sets: ex.sets.slice(0, -1),
        };
      });
    });
  };

  // Add round to all exercises in a superset
  const handleAddSupersetRound = (supersetId: string) => {
    updateWorkoutExercises((prev) => {
      return prev.map((ex) => {
        if (ex.superset_id !== supersetId) return ex;
        const currentSets = ex.sets;
        const lastWorkingSet =
          [...currentSets].reverse().find((s) => (s.set_type || 'normal') !== 'warmup') ||
          currentSets[currentSets.length - 1];
        const newSetNumber = currentSets.length + 1;

        return {
          ...ex,
          sets: [
            ...currentSets,
            {
              set_number: newSetNumber,
              weight: lastWorkingSet
                ? lastWorkingSet.weight
                : ex.is_bodyweight_only
                ? '0'
                : String(getDefaultStartingWeight(ex, maxDumbbellWeightLbs)),
              reps: lastWorkingSet ? lastWorkingSet.reps : '10',
              prev_performance: ex.prev_performance || '—',
              is_completed: false,
              set_type: 'normal',
              rir: null,
            },
          ],
        };
      });
    });
  };

  // Delete trailing uncompleted round across a superset card (when >1 round)
  const handleRemoveTrailingSupersetRound = (supersetId: string) => {
    updateWorkoutExercises((prev) => {
      const group = prev.filter((ex) => ex.superset_id === supersetId);
      const maxRounds = Math.max(...group.map((ex) => ex.sets.length), 1);
      if (maxRounds <= 1) return prev;

      const trailingRoundCompleted = group.some((ex) => Boolean(ex.sets[maxRounds - 1]?.is_completed));
      if (trailingRoundCompleted) return prev;

      return prev.map((ex) => {
        if (ex.superset_id !== supersetId || ex.sets.length < maxRounds) return ex;
        return {
          ...ex,
          sets: ex.sets.slice(0, maxRounds - 1),
        };
      });
    });
  };

  // Open Crowded-Gym Swap Exercise Modal
  const handleOpenSwapModal = (exIdx: number) => {
    setSwapTargetIndex(exIdx);
    setSwapSearch('');
    if (catalogExercises.length === 0) {
      refreshCatalog();
    }
  };

  // Swap exercise in place while keeping superset_id / superset_order & loading history for new lift
  const handleConfirmSwapExercise = async (newEx: Exercise) => {
    if (swapTargetIndex === null || swapping) return;
    setSwapping(true);

    try {
      const userId = draft?.userId || '';
      const historyMap = await fetchExerciseHistoryMap(userId, [newEx.id]);
      const history = historyMap[newEx.id];
      const fallbackRest = defaultRestSeconds || 60;
      const isBw = Boolean(newEx.is_bodyweight_only);
      const isUni = Boolean(newEx.is_unilateral);
      const eq = resolveExerciseEquipment(newEx);
      const clampDb = (w: number) =>
        eq === 'dumbbell' && maxDumbbellWeightLbs && maxDumbbellWeightLbs > 0
          ? Math.min(w, maxDumbbellWeightLbs)
          : w;

      updateWorkoutExercises((prev) => {
        return prev.map((oldEx, idx) => {
          if (idx !== swapTargetIndex) return oldEx;

          const firstSet = history?.completedSets?.[0];
          const lastSet = history?.completedSets?.[history.completedSets.length - 1];
          const prescribedReps = oldEx.target_rep_max ?? oldEx.target_rep_min ?? 10;

          let baseWeight = isBw
            ? '0'
            : String(getDefaultStartingWeight(newEx, maxDumbbellWeightLbs));
          let baseReps = String(prescribedReps);
          let summary = '—';

          if (history) {
            if (isBw) {
              baseReps =
                history.nextTargetReps !== null
                  ? String(history.nextTargetReps)
                  : lastSet?.reps !== null && lastSet?.reps !== undefined
                  ? String(lastSet.reps)
                  : firstSet?.reps !== null && firstSet?.reps !== undefined
                  ? String(firstSet.reps)
                  : String(prescribedReps);
              summary =
                lastSet?.reps !== null && lastSet?.reps !== undefined
                  ? `BW × ${lastSet.reps}`
                  : '—';
            } else {
              const resolvedW =
                history.nextTargetWeight !== null
                  ? history.nextTargetWeight
                  : history.lastCompletedWeight ?? history.maxCompletedWeight ?? firstSet?.weight;
              baseWeight =
                resolvedW !== null && resolvedW !== undefined
                  ? String(clampDb(Number(resolvedW)))
                  : String(getDefaultStartingWeight(newEx, maxDumbbellWeightLbs));
              baseReps =
                history.nextTargetReps !== null
                  ? String(history.nextTargetReps)
                  : lastSet?.reps !== null && lastSet?.reps !== undefined
                  ? String(lastSet.reps)
                  : String(prescribedReps);
              if (lastSet && lastSet.weight !== null && lastSet.reps !== null) {
                summary = `${lastSet.weight} lbs × ${lastSet.reps}`;
              }
            }
          }

          const newSets: ActiveWorkoutSet[] = oldEx.sets.map((s, sIdx) => {
            const histSet = history?.completedSets?.[sIdx];
            const setPrev = histSet
              ? isBw
                ? histSet.reps !== null
                  ? `BW × ${histSet.reps}`
                  : summary
                : histSet.weight !== null && histSet.reps !== null
                ? `${histSet.weight} lbs × ${histSet.reps}`
                : summary
              : summary;

            return {
              set_number: s.set_number,
              weight: baseWeight,
              reps: histSet?.reps !== null && histSet?.reps !== undefined ? String(histSet.reps) : baseReps,
              prev_performance: setPrev,
              is_completed: false,
              set_type: s.set_type || 'normal',
              rir: null,
            };
          });

          return {
            ...oldEx,
            routine_exercise_id: '', // Do not overwrite original routine template on finish
            is_swapped: true,
            exercise_id: newEx.id,
            name: newEx.name,
            default_rest_timer_seconds: newEx.default_rest_timer_seconds || fallbackRest,
            is_bodyweight_only: isBw,
            is_unilateral: isUni,
            equipment: eq,
            prev_performance: summary,
            next_target_weight: baseWeight,
            is_target_weight_manually_edited: false,
            next_target_reps: baseReps,
            is_target_reps_manually_edited: false,
            sets: newSets,
          };
        });
      });

      setSwapTargetIndex(null);
      setSwapSearch('');
    } finally {
      setSwapping(false);
    }
  };

  // Finish Workout Action (transitions Zustand draft to pending_sync and hands off without URL JSON params)
  const handleFinishWorkout = () => {
    const completedCount = workoutExercises.reduce(
      (acc, ex) => acc + ex.sets.filter((s) => s.is_completed).length,
      0
    );

    if (completedCount === 0) {
      if (Platform.OS === 'web') {
        window.alert('No Sets Logged: Please complete at least 1 set before finishing.');
      } else {
        Alert.alert('No Sets Logged', 'Please complete at least 1 set before finishing.');
      }
      return;
    }

    const durationSeconds = Math.max(Math.round((Date.now() - startedAtTimestamp) / 1000), 60);
    markPendingSync(durationSeconds);
    router.replace('/workout/complete');
  };

  if (loading || !hasHydrated) {
    return (
      <View className="flex-1 bg-slate-950 justify-center items-center">
        <ActivityIndicator size="large" color="#3b82f6" />
        <Text className="text-slate-400 mt-4 font-medium">Loading Gym Floor Logger...</Text>
      </View>
    );
  }

  // Format timer text
  const formatTimer = (secs: number | null) => {
    if (secs === null) return '00:00';
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
  };

  const handleCloseWorkout = () => {
    const exitWorkout = () => {
      clearActiveWorkout();
      if (router.canGoBack()) {
        router.back();
      } else {
        router.replace('/(tabs)');
      }
    };

    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined' && window.confirm('Discard Workout? Are you sure you want to exit without saving?')) {
        exitWorkout();
      }
    } else {
      Alert.alert(
        'Discard Workout?',
        'Are you sure you want to exit without saving?',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Discard', style: 'destructive', onPress: exitWorkout }
        ]
      );
    }
  };

  let liveTonnage = 0;
  let liveCompletedSets = 0;
  let liveTotalSets = 0;

  workoutExercises.forEach((ex) => {
    ex.sets.forEach((st) => {
      if ((st.set_type || 'normal') !== 'warmup') {
        liveTotalSets++;
      }
      if (isWorkingCompletedSet(st)) {
        liveCompletedSets++;
        liveTonnage += getSetTonnage(
          parseFloat(st.weight) || 0,
          parseInt(st.reps, 10) || 0,
          ex.is_unilateral
        );
      }
    });
  });

  const elapsedSecs = Math.max(Math.round((Date.now() - startedAtTimestamp) / 1000), 1);
  const elapsedMins = Math.max(Math.round(elapsedSecs / 60), 1);
  const liveDensity = elapsedMins > 0 ? Math.round(liveTonnage / elapsedMins) : 0;
  const isTransitionTimer = restTimerLabel === 'Transition • Next Lift';
  const swapTargetExercise = swapTargetIndex !== null ? workoutExercises[swapTargetIndex] : null;

  return (
    <View className="flex-1 bg-slate-950">
      {/* Top Navigation Header */}
      <View 
        style={{ paddingTop: Math.max(insets.top, 16) + 8 }}
        className="px-6 pb-3 bg-slate-900 border-b border-slate-800 flex-row justify-between items-center"
      >
        <View className="flex-1 mr-3">
          <View className="flex-row items-center flex-wrap gap-2 mb-0.5">
            <Text className="text-blue-500 text-xs font-bold uppercase tracking-widest">
              Best Damn Workout Tracker Ever
            </Text>
            <View className="bg-indigo-500/20 px-2 py-0.5 rounded-md border border-indigo-500/30">
              <Text className="text-indigo-300 text-[10px] font-bold uppercase tracking-wider">
                Cycle {cycleNumber}/{cyclesPerRoutine} • Target {targetCycleRIR} RIR
              </Text>
            </View>
          </View>
          <Text className="text-slate-400 font-semibold text-xs uppercase tracking-wider">
            {routineName} • Day {dayNumber}
          </Text>
          <Text className="text-white text-2xl font-bold">{activeDayName}</Text>
        </View>
        <TouchableOpacity 
          onPress={handleCloseWorkout}
          hitSlop={{ top: 16, bottom: 16, left: 16, right: 16 }}
          activeOpacity={0.7}
          className="w-11 h-11 bg-slate-800 rounded-full items-center justify-center border border-slate-700"
        >
          <X color="#94a3b8" size={22} />
        </TouchableOpacity>
      </View>

      {/* Live Gym-Floor Real-Time Dashboard Bar */}
      <View className="bg-slate-900/95 px-4 py-2.5 border-b border-slate-800/90 flex-row justify-between items-center">
        <View className="flex-row items-center">
          <Flame color="#f97316" size={16} className="mr-1" />
          <Text className="text-white font-black text-xs">
            {Math.round(liveTonnage).toLocaleString()} <Text className="text-slate-400 font-normal">lbs</Text>
          </Text>
        </View>

        <View className="flex-row items-center">
          <Dumbbell color="#60a5fa" size={14} className="mr-1" />
          <Text className="text-white font-black text-xs">
            {liveCompletedSets}/{liveTotalSets} <Text className="text-slate-400 font-normal">sets</Text>
          </Text>
        </View>

        <View className="flex-row items-center">
          <Zap color="#34d399" size={14} className="mr-1" />
          <Text className="text-white font-black text-xs">
            {liveDensity} <Text className="text-slate-400 font-normal">lbs/m</Text>
          </Text>
        </View>
      </View>

      {/* Main Exercise Set Logger */}
      <ScrollView className="flex-1 px-4 pt-4">
        {(() => {
          const supersetCounts: Record<string, number> = {};
          workoutExercises.forEach((ex) => {
            if (ex.superset_id) {
              supersetCounts[ex.superset_id] = (supersetCounts[ex.superset_id] || 0) + 1;
            }
          });

          const supersetLetterMap: Record<string, string> = {};
          let letterCode = 65; // 'A'

          workoutExercises.forEach((ex) => {
            if (
              ex.superset_id &&
              (supersetCounts[ex.superset_id] || 0) >= 2 &&
              !supersetLetterMap[ex.superset_id]
            ) {
              supersetLetterMap[ex.superset_id] = String.fromCharCode(letterCode++);
            }
          });

          const processedSupersets = new Set<string>();
          const elements: any[] = [];

          for (let i = 0; i < workoutExercises.length; i++) {
            const ex = workoutExercises[i];
            const isValidSuperset = Boolean(
              ex.superset_id && (supersetCounts[ex.superset_id] || 0) >= 2
            );

            if (!isValidSuperset) {
              const exIdx = i;
              let topSetE1RM = 0;
              ex.sets.forEach((st) => {
                if (isWorkingCompletedSet(st)) {
                  const e1rm = calculateEstimated1RM(parseFloat(st.weight) || 0, parseInt(st.reps, 10) || 0);
                  if (e1rm > topSetE1RM) topSetE1RM = e1rm;
                }
              });

              const repRangeLabel = formatRepRange(ex.target_rep_min, ex.target_rep_max);
              const effectiveRest = getEffectiveRestSeconds(ex.default_rest_timer_seconds);
              const eqLabel = EQUIPMENT_LABELS[resolveExerciseEquipment(ex)];
              const atDbCap = isExerciseAtDbCap(ex, maxDumbbellWeightLbs);
              const canRemoveSet =
                ex.sets.length > 1 && !ex.sets[ex.sets.length - 1].is_completed;

              elements.push(
                <View key={ex.routine_exercise_id || `standalone_${exIdx}`} className="bg-slate-900 p-4 rounded-3xl border border-slate-800 mb-6">
                  <View className="flex-row justify-between items-start mb-3">
                    <View className="flex-row items-center flex-1 mr-2">
                      <View className="w-9 h-9 bg-blue-600/20 rounded-xl items-center justify-center mr-3 border border-blue-500/30">
                        <Dumbbell color="#60a5fa" size={18} />
                      </View>
                      <View className="flex-1">
                        <View className="flex-row items-center flex-wrap gap-1.5">
                          <Text className="text-white font-bold text-lg">{ex.name}</Text>
                          {ex.is_unilateral && (
                            <View className="bg-cyan-500/20 px-1.5 py-0.5 rounded border border-cyan-500/40">
                              <Text className="text-cyan-300 text-[9px] font-extrabold uppercase tracking-wider">
                                PER SIDE
                              </Text>
                            </View>
                          )}
                          {ex.is_swapped && (
                            <View className="bg-cyan-500/20 px-1.5 py-0.5 rounded border border-cyan-500/40">
                              <Text className="text-cyan-300 text-[9px] font-bold uppercase">Swapped</Text>
                            </View>
                          )}
                        </View>
                        <Text className="text-slate-400 text-xs">
                          {eqLabel} • {effectiveRest}s Rest
                          {repRangeLabel ? ` • Target ${repRangeLabel}` : ''}
                        </Text>
                      </View>
                    </View>

                    <View className="items-end gap-1.5">
                      <TouchableOpacity
                        onPress={() => handleOpenSwapModal(exIdx)}
                        activeOpacity={0.7}
                        className="bg-slate-800 px-2.5 py-1.5 rounded-xl border border-slate-700 flex-row items-center"
                      >
                        <RefreshCw color="#94a3b8" size={12} className="mr-1" />
                        <Text className="text-slate-300 text-[11px] font-bold">Swap</Text>
                      </TouchableOpacity>
                      {topSetE1RM > 0 && !ex.is_bodyweight_only && (
                        <View className="bg-purple-500/20 px-2 py-0.5 rounded-lg border border-purple-500/30">
                          <Text className="text-purple-300 text-[10px] font-black">
                            1RM ~{Math.round(topSetE1RM)}
                          </Text>
                        </View>
                      )}
                    </View>
                  </View>

                  {/* Set Table Column Headers */}
                  <View className="flex-row items-center py-2 px-2.5 mb-1">
                    <Text className="w-8 text-slate-500 text-xs font-bold text-center">SET</Text>
                    <Text className="w-16 text-slate-500 text-xs font-bold px-1">PREV</Text>
                    <Text className="flex-1 text-slate-500 text-xs font-bold text-center">
                      {ex.is_bodyweight_only ? 'LOAD' : ex.is_unilateral ? 'LBS (EA)' : 'LBS'}
                    </Text>
                    <Text className="flex-1 text-slate-500 text-xs font-bold text-center">REPS</Text>
                    <Text className="w-11 text-slate-500 text-xs font-bold text-center">RIR</Text>
                    <Text className="w-10 text-slate-500 text-xs font-bold text-right">DONE</Text>
                  </View>

                  {/* Set Rows */}
                  {ex.sets.map((setData, setIdx) => (
                    <SetRow
                      key={setData.set_number}
                      setIndex={setData.set_number}
                      setType={setData.set_type || 'normal'}
                      rir={setData.rir ?? null}
                      isBodyweightOnly={ex.is_bodyweight_only}
                      isUnilateral={Boolean(ex.is_unilateral)}
                      weight={setData.weight}
                      reps={setData.reps}
                      prevPerformance={setData.prev_performance || ex.prev_performance}
                      isCompleted={setData.is_completed}
                      onToggleComplete={() => handleToggleSetComplete(exIdx, setIdx)}
                      onChangeWeight={(v) => handleChangeWeight(exIdx, setIdx, v)}
                      onChangeReps={(v) => handleChangeReps(exIdx, setIdx, v)}
                      onCycleSetType={() => handleCycleSetType(exIdx, setIdx)}
                      onCycleRir={() => handleCycleRir(exIdx, setIdx)}
                    />
                  ))}

                  {/* Add / Remove Trailing Uncompleted Set Row */}
                  <View className="flex-row gap-2 mt-2">
                    <TouchableOpacity 
                      onPress={() => handleAddSet(exIdx)}
                      className="flex-1 py-2.5 items-center justify-center bg-slate-800/60 rounded-xl border border-slate-700/50 flex-row"
                    >
                      <Plus color="#94a3b8" size={16} className="mr-1" />
                      <Text className="text-slate-300 font-semibold text-sm">Add Set</Text>
                    </TouchableOpacity>
                    {canRemoveSet && (
                      <TouchableOpacity
                        onPress={() => handleRemoveTrailingSet(exIdx)}
                        className="px-4 py-2.5 items-center justify-center bg-slate-800/60 rounded-xl border border-rose-500/30 flex-row"
                      >
                        <Minus color="#fb7185" size={15} className="mr-1" />
                        <Text className="text-rose-300 font-semibold text-sm">Remove Set</Text>
                      </TouchableOpacity>
                    )}
                  </View>

                  {/* Fresh Memory Overload Target Input */}
                  <View className="mt-4 pt-3 border-t border-slate-800 flex-row items-center justify-between flex-wrap gap-2">
                    <View className="flex-row items-center">
                      <Sparkles color="#a78bfa" size={16} className="mr-2" />
                      <Text className="text-purple-300 text-xs font-semibold">
                        {ex.is_bodyweight_only
                          ? 'Next Target Reps'
                          : atDbCap
                          ? `Next Target Reps (At ${maxDumbbellWeightLbs} lb Cap)`
                          : 'Next Target Weight'}
                      </Text>
                    </View>
                    {ex.is_bodyweight_only ? (
                      <View className="flex-row items-center bg-slate-800 px-3 py-1.5 rounded-xl border border-slate-700">
                        <TextInput
                          className="text-white font-bold text-sm w-16 text-center"
                          style={{ textAlignVertical: 'center', includeFontPadding: false }}
                          keyboardType="numeric"
                          value={ex.next_target_reps || ''}
                          onChangeText={(v) => handleChangeNextTargetReps(exIdx, v)}
                          selectTextOnFocus
                        />
                        <Text className="text-slate-400 text-xs font-medium ml-1">reps</Text>
                      </View>
                    ) : atDbCap ? (
                      <View className="flex-row items-center gap-2">
                        <View className="flex-row items-center bg-slate-800/70 px-2.5 py-1.5 rounded-xl border border-emerald-500/30">
                          <TextInput
                            className="text-emerald-300 font-bold text-xs w-10 text-center"
                            style={{ textAlignVertical: 'center', includeFontPadding: false }}
                            keyboardType="numeric"
                            value={ex.next_target_weight}
                            onChangeText={(v) => handleChangeNextTarget(exIdx, v)}
                            selectTextOnFocus
                          />
                          <Text className="text-emerald-400/80 text-[11px] font-medium">
                            {ex.is_unilateral ? 'lbs ea' : 'lbs'}
                          </Text>
                        </View>
                        <View className="flex-row items-center bg-slate-800 px-3 py-1.5 rounded-xl border border-purple-500/40">
                          <TextInput
                            className="text-white font-bold text-sm w-12 text-center"
                            style={{ textAlignVertical: 'center', includeFontPadding: false }}
                            keyboardType="numeric"
                            value={ex.next_target_reps || ''}
                            onChangeText={(v) => handleChangeNextTargetReps(exIdx, v)}
                            selectTextOnFocus
                          />
                          <Text className="text-purple-300 text-xs font-medium ml-1">reps</Text>
                        </View>
                      </View>
                    ) : (
                      <View className="flex-row items-center bg-slate-800 px-3 py-1.5 rounded-xl border border-slate-700">
                        <TextInput
                          className="text-white font-bold text-sm w-16 text-center"
                          style={{ textAlignVertical: 'center', includeFontPadding: false }}
                          keyboardType="numeric"
                          value={ex.next_target_weight}
                          onChangeText={(v) => handleChangeNextTarget(exIdx, v)}
                          selectTextOnFocus
                        />
                        <Text className="text-slate-400 text-xs font-medium ml-1">
                          {ex.is_unilateral ? 'lbs ea' : 'lbs'}
                        </Text>
                      </View>
                    )}
                  </View>
                </View>
              );
            } else if (ex.superset_id && !processedSupersets.has(ex.superset_id)) {
              processedSupersets.add(ex.superset_id);
              const sId = ex.superset_id;
              const letter = supersetLetterMap[sId] || 'A';
              const sortedRawGroup = workoutExercises
                .map((e, idx) => ({ ex: e, originalIndex: idx }))
                .filter((item) => item.ex.superset_id === sId)
                .sort((a, b) => (a.ex.superset_order || 1) - (b.ex.superset_order || 1));

              const groupItems: SupersetGroupItem[] = sortedRawGroup.map((item, idx) => ({
                ...item,
                slotTag: `${letter}${item.ex.superset_order || idx + 1}`,
              }));

              const synergy = getSupersetSynergy(
                groupItems.map((g) => ({
                  name: g.ex.name,
                  exercise_muscle_groups: catalogById.get(g.ex.exercise_id)?.exercise_muscle_groups || [],
                }))
              );

              const maxRounds = Math.max(...groupItems.map((item) => item.ex.sets.length), 1);
              const roundRestDuration = lockRestTimerToDefault
                ? defaultRestSeconds || 60
                : Math.max(
                    ...groupItems.map((item) =>
                      getEffectiveRestSeconds(item.ex.default_rest_timer_seconds)
                    )
                  );
              const anyGroupUnilateral = groupItems.some((item) => item.ex.is_unilateral);
              const canRemoveTrailingRound =
                maxRounds > 1 &&
                !groupItems.some((item) => Boolean(item.ex.sets[maxRounds - 1]?.is_completed));

              elements.push(
                <View key={`superset_${sId}`} className="bg-indigo-950/20 border-2 border-indigo-500/40 rounded-3xl p-4 mb-6">
                  {/* Superset Header Banner */}
                  <View className="mb-4 pb-3 border-b border-indigo-500/30">
                    <View className="flex-row justify-between items-center flex-wrap gap-1.5 mb-2.5">
                      <View className="flex-row items-center flex-wrap gap-1.5 flex-1 mr-2">
                        <View className="bg-indigo-600 px-3 py-1 rounded-xl flex-row items-center">
                          <Layers color="white" size={14} className="mr-1.5" />
                          <Text className="text-white font-extrabold text-xs tracking-wider">SUPERSET {letter}</Text>
                        </View>
                        {synergy && (
                          <View className={`${synergy.bgClass} ${synergy.borderClass} border px-2 py-0.5 rounded-lg`}>
                            <Text className={`${synergy.textClass} text-[10px] font-bold`}>
                              {synergy.label}
                            </Text>
                          </View>
                        )}
                        <View className="bg-indigo-500/20 px-2 py-0.5 rounded-lg border border-indigo-500/30">
                          <Text className="text-indigo-300 text-[10px] font-bold">
                            {groupItems.length} Exercises • {maxRounds} Rounds
                          </Text>
                        </View>
                      </View>
                      <View className="flex-row items-center shrink-0">
                        <Timer color="#a78bfa" size={13} className="mr-1" />
                        <Text className="text-indigo-300 text-xs font-semibold">{roundRestDuration}s Rest</Text>
                      </View>
                    </View>

                    {/* 2-Line Per-Lift Header Cards (Row 1: Tag, Name, Badges, Swap; Row 2: Live 1RM + Next Target) */}
                    <View className="gap-2">
                      {groupItems.map((g) => {
                        const groupEx = g.ex;
                        const originalExIdx = g.originalIndex;
                        const tag = g.slotTag;
                        const slotRange = formatRepRange(groupEx.target_rep_min, groupEx.target_rep_max);
                        const atCap = isExerciseAtDbCap(groupEx, maxDumbbellWeightLbs);

                        let topSetE1RM = 0;
                        groupEx.sets.forEach((st) => {
                          if (isWorkingCompletedSet(st)) {
                            const e1rm = calculateEstimated1RM(
                              parseFloat(st.weight) || 0,
                              parseInt(st.reps, 10) || 0
                            );
                            if (e1rm > topSetE1RM) topSetE1RM = e1rm;
                          }
                        });

                        return (
                          <View
                            key={`slot_hdr_${originalExIdx}`}
                            className="bg-slate-900/80 px-3 py-2.5 rounded-xl border border-indigo-500/25"
                          >
                            {/* Row 1: Tag, Exercise Name, Badges, Swap */}
                            <View className="flex-row items-center justify-between">
                              <View className="flex-row items-center flex-1 flex-wrap gap-1.5 mr-2 min-w-0">
                                <View className="bg-indigo-500/30 px-1.5 py-0.5 rounded border border-indigo-500/40">
                                  <Text className="text-indigo-200 font-mono font-bold text-[10px]">{tag}</Text>
                                </View>
                                <Text className="text-slate-100 text-xs font-bold flex-shrink" numberOfLines={1}>
                                  {groupEx.name}
                                </Text>
                                {groupEx.is_unilateral && (
                                  <View className="bg-cyan-500/20 px-1 py-0.5 rounded border border-cyan-500/40">
                                    <Text className="text-cyan-300 text-[8px] font-extrabold">PER SIDE</Text>
                                  </View>
                                )}
                                {groupEx.is_swapped && (
                                  <View className="bg-cyan-500/20 px-1 py-0.5 rounded border border-cyan-500/40">
                                    <Text className="text-cyan-300 text-[8px] font-bold uppercase">Swapped</Text>
                                  </View>
                                )}
                                {slotRange && (
                                  <View className="bg-indigo-500/15 px-1.5 py-0.5 rounded border border-indigo-500/30">
                                    <Text className="text-indigo-300 text-[10px] font-semibold">
                                      {slotRange}
                                    </Text>
                                  </View>
                                )}
                              </View>
                              <TouchableOpacity
                                onPress={() => handleOpenSwapModal(originalExIdx)}
                                activeOpacity={0.7}
                                className="bg-slate-800 px-2.5 py-1 rounded-lg border border-slate-700 flex-row items-center shrink-0"
                              >
                                <RefreshCw color="#94a3b8" size={11} className="mr-1" />
                                <Text className="text-slate-300 text-[10px] font-bold">Swap</Text>
                              </TouchableOpacity>
                            </View>

                            {/* Row 2: Live 1RM + Next Target Control */}
                            <View className="mt-2 pt-2 border-t border-slate-800/80 flex-row items-center justify-between flex-wrap gap-2">
                              <View className="flex-row items-center flex-wrap gap-1.5">
                                {topSetE1RM > 0 && !groupEx.is_bodyweight_only && (
                                  <View className="bg-purple-500/20 px-2 py-0.5 rounded-lg border border-purple-500/30">
                                    <Text className="text-purple-300 text-[10px] font-black">
                                      1RM ~{Math.round(topSetE1RM)}
                                    </Text>
                                  </View>
                                )}
                                <View className="flex-row items-center">
                                  <Sparkles color="#a78bfa" size={12} className="mr-1" />
                                  <Text className="text-purple-300 text-[11px] font-semibold">
                                    {groupEx.is_bodyweight_only
                                      ? 'Next Target Reps'
                                      : atCap
                                      ? `Next Reps (${maxDumbbellWeightLbs} lb Cap)`
                                      : 'Next Target'}
                                  </Text>
                                </View>
                              </View>

                              {groupEx.is_bodyweight_only ? (
                                <View className="flex-row items-center bg-slate-950 px-2.5 py-1 rounded-lg border border-slate-700">
                                  <TextInput
                                    className="text-white font-bold text-xs w-12 text-center"
                                    style={{ textAlignVertical: 'center', includeFontPadding: false }}
                                    keyboardType="numeric"
                                    value={groupEx.next_target_reps || ''}
                                    onChangeText={(v) => handleChangeNextTargetReps(originalExIdx, v)}
                                    selectTextOnFocus
                                  />
                                  <Text className="text-slate-400 text-[10px] font-medium ml-1">reps</Text>
                                </View>
                              ) : atCap ? (
                                <View className="flex-row items-center gap-1.5">
                                  <View className="flex-row items-center bg-slate-950/70 px-2 py-1 rounded-lg border border-emerald-500/30">
                                    <TextInput
                                      className="text-emerald-300 font-bold text-xs w-9 text-center"
                                      style={{ textAlignVertical: 'center', includeFontPadding: false }}
                                      keyboardType="numeric"
                                      value={groupEx.next_target_weight}
                                      onChangeText={(v) => handleChangeNextTarget(originalExIdx, v)}
                                      selectTextOnFocus
                                    />
                                    <Text className="text-emerald-400/80 text-[10px] font-medium">
                                      {groupEx.is_unilateral ? 'lb ea' : 'lb'}
                                    </Text>
                                  </View>
                                  <View className="flex-row items-center bg-slate-950 px-2.5 py-1 rounded-lg border border-purple-500/40">
                                    <TextInput
                                      className="text-white font-bold text-xs w-10 text-center"
                                      style={{ textAlignVertical: 'center', includeFontPadding: false }}
                                      keyboardType="numeric"
                                      value={groupEx.next_target_reps || ''}
                                      onChangeText={(v) => handleChangeNextTargetReps(originalExIdx, v)}
                                      selectTextOnFocus
                                    />
                                    <Text className="text-purple-300 text-[10px] font-medium ml-1">reps</Text>
                                  </View>
                                </View>
                              ) : (
                                <View className="flex-row items-center bg-slate-950 px-2.5 py-1 rounded-lg border border-slate-700">
                                  <TextInput
                                    className="text-white font-bold text-xs w-12 text-center"
                                    style={{ textAlignVertical: 'center', includeFontPadding: false }}
                                    keyboardType="numeric"
                                    value={groupEx.next_target_weight}
                                    onChangeText={(v) => handleChangeNextTarget(originalExIdx, v)}
                                    selectTextOnFocus
                                  />
                                  <Text className="text-slate-400 text-[10px] font-medium ml-1">
                                    {groupEx.is_unilateral ? 'lbs ea' : 'lbs'}
                                  </Text>
                                </View>
                              )}
                            </View>
                          </View>
                        );
                      })}
                    </View>
                  </View>

                  {/* Superset Rounds */}
                  {Array.from({ length: maxRounds }).map((_, roundIdx) => (
                    <SupersetRoundCard
                      key={`round_${sId}_${roundIdx + 1}`}
                      supersetId={sId}
                      letter={letter}
                      roundIdx={roundIdx}
                      roundRestDuration={roundRestDuration}
                      anyGroupUnilateral={anyGroupUnilateral}
                      isUnifiedSupersetMode={supersetTransitionSeconds === 0}
                      groupItems={groupItems}
                      onToggleRound={handleToggleSupersetRound}
                      onToggleSetComplete={handleToggleSetComplete}
                      onChangeWeight={handleChangeWeight}
                      onChangeReps={handleChangeReps}
                      onCycleSetType={handleCycleSetType}
                      onCycleRir={handleCycleRir}
                    />
                  ))}

                  {/* Add / Remove Trailing Uncompleted Superset Round Buttons */}
                  <View className="flex-row gap-2">
                    <TouchableOpacity
                      onPress={() => handleAddSupersetRound(sId)}
                      className="flex-1 py-2.5 items-center justify-center bg-indigo-900/40 rounded-xl border border-indigo-500/40 flex-row"
                    >
                      <Plus color="#a78bfa" size={16} className="mr-1.5" />
                      <Text className="text-indigo-200 font-bold text-sm">Add Round to {letter}</Text>
                    </TouchableOpacity>
                    {canRemoveTrailingRound && (
                      <TouchableOpacity
                        onPress={() => handleRemoveTrailingSupersetRound(sId)}
                        className="px-4 py-2.5 items-center justify-center bg-slate-900/80 rounded-xl border border-rose-500/30 flex-row"
                      >
                        <Minus color="#fb7185" size={15} className="mr-1" />
                        <Text className="text-rose-300 font-semibold text-sm">Remove Round</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                </View>
              );
            }
          }

          return elements;
        })()}

        {/* Finish Workout CTA Button */}
        <TouchableOpacity
          onPress={handleFinishWorkout}
          className="bg-emerald-600 p-4 rounded-2xl flex-row items-center justify-center mb-24 shadow-lg shadow-emerald-900/30"
        >
          <Check color="white" size={22} className="mr-2" />
          <Text className="text-white font-bold text-xl">Finish Workout</Text>
        </TouchableOpacity>
      </ScrollView>

      {/* Floating Rest / Transition Timer Overlay Bar */}
      {timerSeconds !== null && timerSeconds > 0 && (
        <View
          className={`absolute bottom-6 left-4 right-4 bg-slate-900/95 p-4 rounded-2xl flex-row items-center justify-between shadow-2xl backdrop-blur-md border ${
            isTransitionTimer
              ? 'border-cyan-500/50 shadow-cyan-900/40'
              : 'border-indigo-500/50 shadow-indigo-900/40'
          }`}
        >
          <View className="flex-row items-center flex-1 mr-2">
            <View
              className={`w-10 h-10 rounded-xl items-center justify-center mr-3 border ${
                isTransitionTimer
                  ? 'bg-cyan-600/30 border-cyan-500/40'
                  : 'bg-indigo-600/30 border-indigo-500/40'
              }`}
            >
              <Timer color={isTransitionTimer ? '#22d3ee' : '#a78bfa'} size={20} />
            </View>
            <View className="flex-1">
              <Text
                className={`text-xs font-semibold uppercase ${
                  isTransitionTimer ? 'text-cyan-300' : 'text-slate-400'
                }`}
                numberOfLines={1}
              >
                {restTimerLabel || 'Rest Timer'}
              </Text>
              <Text className="text-white text-2xl font-bold font-mono">
                {formatTimer(timerSeconds)}
              </Text>
            </View>
          </View>

          <View className="flex-row gap-2">
            <TouchableOpacity
              onPress={() => {
                const baseEnd = restTimerEndTimestamp ?? Date.now();
                const newEnd = Math.max(Date.now(), baseEnd) + 30 * 1000;
                const newTotal = (restTimerTotalSeconds ?? timerSeconds ?? 0) + 30;
                setRestTimer(newEnd, newTotal, restTimerLabel);
              }}
              className="bg-slate-800 px-3 py-2 rounded-xl border border-slate-700 flex-row items-center"
            >
              <Plus color={isTransitionTimer ? '#22d3ee' : '#a78bfa'} size={14} className="mr-1" />
              <Text
                className={`text-xs font-bold ${
                  isTransitionTimer ? 'text-cyan-300' : 'text-indigo-300'
                }`}
              >
                +30s
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => {
                setRestTimer(null, null);
                setTimerSeconds(null);
              }}
              className="bg-slate-800 px-3 py-2 rounded-xl border border-slate-700 flex-row items-center"
            >
              <FastForward color="#94a3b8" size={14} className="mr-1" />
              <Text className="text-slate-300 text-xs font-semibold">Skip</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* Crowded-Gym Swap Exercise Modal */}
      <Modal
        visible={swapTargetIndex !== null}
        transparent
        animationType="slide"
        onRequestClose={() => {
          if (!swapping) setSwapTargetIndex(null);
        }}
      >
        <View className="flex-1 bg-black/75 justify-end">
          <View className="bg-slate-900 rounded-t-3xl border-t border-slate-800 px-5 pt-5 pb-8 max-h-[82%]">
            <View className="flex-row justify-between items-center mb-3">
              <View className="flex-1 mr-3">
                <Text className="text-white text-xl font-bold">Swap Exercise</Text>
                <Text className="text-slate-400 text-xs mt-0.5" numberOfLines={1}>
                  Replacing: {swapTargetExercise?.name || 'Exercise'} (session-only)
                </Text>
              </View>
              <TouchableOpacity
                onPress={() => {
                  if (!swapping) setSwapTargetIndex(null);
                }}
                className="w-9 h-9 bg-slate-800 rounded-full items-center justify-center border border-slate-700"
              >
                <X color="#94a3b8" size={18} />
              </TouchableOpacity>
            </View>

            <View className="flex-row items-center bg-slate-800 rounded-xl px-3 py-2.5 border border-slate-700 mb-3">
              <Search color="#94a3b8" size={16} className="mr-2" />
              <TextInput
                className="flex-1 text-white text-sm font-medium"
                placeholder="Search by exercise, equipment, or muscle..."
                placeholderTextColor="#64748b"
                value={swapSearch}
                onChangeText={setSwapSearch}
                autoCapitalize="none"
              />
            </View>

            {/* Equipment Filter Chips */}
            <View className="mb-3">
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
                {(
                  [
                    { key: 'my_gym', label: myGymChipLabel },
                    { key: 'dumbbell', label: 'Dumbbell' },
                    { key: 'bodyweight', label: 'Bodyweight' },
                    { key: 'all', label: 'All' },
                  ] as const
                ).map((chip) => {
                  const active = swapEquipmentFilter === chip.key;
                  return (
                    <TouchableOpacity
                      key={chip.key}
                      onPress={() => setSwapEquipmentFilter(chip.key)}
                      className={`px-3 py-1.5 rounded-full border ${
                        active
                          ? 'bg-emerald-600/25 border-emerald-500'
                          : 'bg-slate-800 border-slate-700'
                      }`}
                    >
                      <Text className={`text-xs font-bold ${active ? 'text-emerald-300' : 'text-slate-300'}`}>
                        {chip.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </ScrollView>
            </View>

            {catalogLoading || swapping ? (
              <View className="py-10 items-center justify-center">
                <ActivityIndicator color="#60a5fa" size="large" />
                <Text className="text-slate-400 text-xs mt-3">
                  {swapping ? 'Loading exercise history...' : 'Loading exercise catalog...'}
                </Text>
              </View>
            ) : (
              <ScrollView className="max-h-96" showsVerticalScrollIndicator={false}>
                {filteredSwapExercises.map((catEx) => {
                  const muscles = (catEx.exercise_muscle_groups || [])
                    .map((m) => String(normalizeMuscleGroup(m.muscle_group)))
                    .join(', ');
                  const eqLabel = EQUIPMENT_LABELS[resolveExerciseEquipment(catEx)];
                  return (
                    <TouchableOpacity
                      key={catEx.id}
                      onPress={() => handleConfirmSwapExercise(catEx)}
                      activeOpacity={0.7}
                      className="bg-slate-800/80 border border-slate-700/70 rounded-2xl px-4 py-3 mb-2 flex-row items-center justify-between"
                    >
                      <View className="flex-1 mr-3">
                        <View className="flex-row items-center flex-wrap gap-1.5">
                          <Text className="text-white font-bold text-sm">{catEx.name}</Text>
                          {catEx.is_unilateral ? (
                            <View className="bg-cyan-500/20 px-1.5 py-0.5 rounded border border-cyan-500/40">
                              <Text className="text-cyan-300 text-[9px] font-extrabold">PER SIDE</Text>
                            </View>
                          ) : null}
                        </View>
                        <Text className="text-slate-400 text-xs mt-0.5">
                          {eqLabel}
                          {muscles ? ` • ${muscles}` : ''}
                        </Text>
                      </View>
                      <View className="bg-blue-600/20 px-2.5 py-1 rounded-lg border border-blue-500/30">
                        <Text className="text-blue-300 text-xs font-bold">Select</Text>
                      </View>
                    </TouchableOpacity>
                  );
                })}
                {filteredSwapExercises.length === 0 && (
                  <View className="py-8 items-center">
                    <Text className="text-slate-400 text-sm">No matching exercises found.</Text>
                  </View>
                )}
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>
    </View>
  );
}
