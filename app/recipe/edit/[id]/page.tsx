'use client';

import Image from 'next/image';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import { doc, getDoc, updateDoc, serverTimestamp } from 'firebase/firestore';
import { auth, firestore, storage } from '@/firebase';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { compressImage } from '@/helpers/compressImage';
import { RecipeData } from '@/app/types/RecipeData';
import { CookingStep } from '@/app/types/CookingStep';
import { generateStepIngredientMentions } from '@/helpers/generateStepIngredientMentions';
import { normalizeIngredientAmountInput } from '@/helpers/ingredientAmountParser';
import { RecipeVisibility } from '@/helpers/recipeVisibility';
import { useAuthUser } from '@/hooks/useAuthUser';
import { useUserFollowing } from '@/hooks/useUserFollowing';
import RecipeReferencePickerModal from '@/app/components/RecipeReferencePickerModal';
import CoAuthorPickerModal, {
    CoAuthorInvitee,
} from '@/app/components/CoAuthorPickerModal';
import { fetchManyUsers } from '@/helpers/fetchManyUsers';
import { createCoAuthorInviteNotification } from '@/helpers/coAuthorInvites';
import {
    RecipeCoverPicker,
    RecipeEditorHeader,
    RecipeEditorNavigation,
    RecipeEditorReview,
    RECIPE_EDITOR_STEPS,
} from '@/app/components/RecipeEditorWizard';

import {
    DndContext,
    PointerSensor,
    KeyboardSensor,
    closestCenter,
    useSensor,
    useSensors,
    DragEndEvent,
} from '@dnd-kit/core';
import {
    SortableContext,
    useSortable,
    verticalListSortingStrategy,
    arrayMove,
    sortableKeyboardCoordinates,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

type StepWithId = CookingStep & {
    id: string;
    imageFile?: File | null;
    imagePreview?: string | null;
};

type IngredientItem = {
    id: string;
    name: string;
    amount: string;
};

type RecipeDoc = RecipeData & {
    // ny struktur (kan mangle i eldre docs)
    ingredientsDetailed?: IngredientItem[];
    portions?: string;
    coAuthors?: Array<{ uid: string; name?: string; photoURL?: string }>;
    coAuthorIds?: string[];
    pendingCoAuthorInviteIds?: string[];
    updatedAt?: unknown;
};

type SelectedCoAuthor = CoAuthorInvitee & {
    status: 'accepted' | 'pending';
};

type DraftPayload = {
    recipeData?: RecipeData;
    // legacy (gammel)
    ingredients?: string[];
    // ny
    ingredientsDetailed?: IngredientItem[];

    portions?: string;
    temperature?: string;
    cookingTime?: string;

    cookingSteps?: StepWithId[];
    newIngredientName?: string;
    newIngredientAmount?: string;

    // NB: blob:-preview funker ikke etter reload, så vi ignorerer den ved hydration
    coverImagePreview?: string | null;
    selectedCoAuthor?: SelectedCoAuthor | null;
    sourceUpdatedAtMs?: number | null;
    linkIngredients?: boolean;
};

const sanitizeRecipeData = (
    value?: Partial<RecipeData> | null
): RecipeData => ({
    title: value?.title ?? '',
    description: value?.description ?? '',
    image: value?.image ?? '',
    bgColor: value?.bgColor ?? '#ffffff',
    fontStyle: value?.fontStyle ?? 'sans-serif',
    cookingSteps: Array.isArray(value?.cookingSteps) ? value.cookingSteps : [],
    ingredients: Array.isArray(value?.ingredients) ? value.ingredients : [],
    temperature: value?.temperature ?? '',
    cookingTime: value?.cookingTime ?? '',
    coverImage: value?.coverImage ?? '',
    portions: value?.portions ?? '',
    visibility: value?.visibility === 'private' ? 'private' : 'public',
    tags: Array.isArray(value?.tags) ? value.tags : [],
});

const makeId = (): string =>
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(16).slice(2)}`;

const getStoredStepImage = (step: Partial<StepWithId>): string => {
    if (step.imagePreview && !step.imagePreview.startsWith('blob:'))
        return step.imagePreview;
    return step.imageUrl?.trim() || '';
};

const revokeBlobUrl = (url?: string | null) => {
    if (url?.startsWith('blob:')) URL.revokeObjectURL(url);
};

function normalizeIngredientName(s: string): string {
    return s.trim();
}

function normalizeIngredientAmount(s: string): string {
    return normalizeIngredientAmountInput(s).formatted;
}

function toIngredientItemsFromStrings(list: string[]): IngredientItem[] {
    return list
        .map((name) => normalizeIngredientName(name))
        .filter(Boolean)
        .map((name) => ({ id: makeId(), name, amount: '' }));
}

function isMeaningfulDraft(draft: DraftPayload): boolean {
    const title = draft.recipeData?.title?.trim() ?? '';
    const desc = draft.recipeData?.description?.trim() ?? '';

    const ingredientsDetailed =
        draft.ingredientsDetailed ??
        (draft.ingredients
            ? toIngredientItemsFromStrings(draft.ingredients)
            : []) ??
        [];

    const steps =
        draft.cookingSteps ??
        (draft.recipeData?.cookingSteps ?? []).map((s) => ({
            ...s,
            id: makeId(),
        }));

    const temperature = (
        draft.temperature ??
        draft.recipeData?.temperature ??
        ''
    ).trim();
    const cookingTime = (
        draft.cookingTime ??
        draft.recipeData?.cookingTime ??
        ''
    ).trim();
    const portions = (
        draft.portions ??
        draft.recipeData?.portions ??
        ''
    ).trim();

    const coverPreview = draft.coverImagePreview ?? null;
    const usablePreview = coverPreview && !coverPreview.startsWith('blob:');

    return Boolean(
        title ||
            desc ||
            ingredientsDetailed.length > 0 ||
            steps.length > 0 ||
            temperature ||
            cookingTime ||
            portions ||
            usablePreview
    );
}

function getUpdatedAtMs(value: unknown): number | null {
    if (!value) return null;

    if (
        typeof value === 'object' &&
        value !== null &&
        'toMillis' in value &&
        typeof (value as { toMillis?: unknown }).toMillis === 'function'
    ) {
        return ((value as { toMillis: () => number }).toMillis() ?? null) as
            | number
            | null;
    }

    if (value instanceof Date) {
        return value.getTime();
    }

    if (
        typeof value === 'object' &&
        value !== null &&
        'seconds' in value &&
        typeof (value as { seconds?: unknown }).seconds === 'number'
    ) {
        const timestampValue = value as {
            seconds: number;
            nanoseconds?: number;
        };
        const seconds = timestampValue.seconds;
        const nanoseconds =
            typeof timestampValue.nanoseconds === 'number'
                ? timestampValue.nanoseconds
                : 0;

        return seconds * 1000 + Math.round(nanoseconds / 1_000_000);
    }

    return null;
}

function SortableStepCard(props: {
    step: StepWithId;
    index: number;
    currentUserId: string;
    followingIds: string[];
    excludeRecipeId?: string;
    onChange: (
        stepId: string,
        field: 'title' | 'description',
        value: string
    ) => void;
    onLinkedRecipeChange: (
        stepId: string,
        linkedRecipe: StepWithId['linkedRecipe'] | null
    ) => void;
    onImageChange: (
        stepId: string,
        event: React.ChangeEvent<HTMLInputElement>
    ) => void;
    onRemoveImage: (stepId: string) => void;
    onRemove: (stepId: string) => void;
}) {
    const [showReferencePicker, setShowReferencePicker] = useState(false);
    const {
        step,
        index,
        currentUserId,
        followingIds,
        excludeRecipeId,
        onChange,
        onLinkedRecipeChange,
        onImageChange,
        onRemoveImage,
        onRemove,
    } = props;

    const {
        attributes,
        listeners,
        setNodeRef,
        transform,
        transition,
        isDragging,
    } = useSortable({
        id: step.id,
    });

    const style: React.CSSProperties = {
        transform: CSS.Transform.toString(transform),
        transition,
    };

    return (
        <div
            ref={setNodeRef}
            style={style}
            className={`rounded-2xl border border-slate-200 p-3 bg-white ${
                isDragging ? 'shadow-lg ring-2 ring-slate-200' : ''
            }`}
        >
            <div className="flex items-start justify-between gap-3">
                <div className="flex-1">
                    <div className="flex items-center gap-2 mb-2">
                        <button
                            type="button"
                            className="h-10 w-10 grid place-items-center rounded-full hover:bg-slate-100 transition cursor-grab active:cursor-grabbing"
                            aria-label="Dra for å flytte steg"
                            {...attributes}
                            {...listeners}
                        >
                            <span className="material-symbols-outlined text-slate-600">
                                drag_indicator
                            </span>
                        </button>

                        <label className="block text-sm font-semibold text-slate-900">
                            Steg {index + 1} – tittel
                        </label>
                    </div>

                    <input
                        type="text"
                        placeholder="f.eks. Forvarm ovnen"
                        value={step.title}
                        onChange={(e) =>
                            onChange(step.id, 'title', e.target.value)
                        }
                        className="w-full p-3 rounded-2xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-200"
                        required
                    />

                    <label className="block text-sm font-semibold text-slate-900 mt-3 mb-2">
                        Beskrivelse
                    </label>
                    <textarea
                        placeholder="Hva gjør man her?"
                        value={step.description}
                        onChange={(e) =>
                            onChange(step.id, 'description', e.target.value)
                        }
                        className="w-full min-h-[90px] p-3 rounded-2xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-200"
                        required
                    />

                    <div className="mt-3">
                        <label className="mb-2 block text-sm font-semibold text-slate-900">
                            Referer til oppskrift
                        </label>
                        {step.linkedRecipe ? (
                            <div className="rounded-2xl border border-slate-200 bg-[#fbfaf4] p-3">
                                <div className="flex items-center gap-3">
                                    <div className="relative flex h-14 w-14 shrink-0 items-center justify-center overflow-hidden rounded-2xl bg-[#ece7d9]">
                                        {step.linkedRecipe.coverImage ? (
                                            <Image
                                                src={step.linkedRecipe.coverImage}
                                                alt={step.linkedRecipe.title}
                                                fill
                                                sizes="56px"
                                                className="object-cover"
                                            />
                                        ) : (
                                            <span className="material-symbols-outlined text-[#496444]">
                                                menu_book
                                            </span>
                                        )}
                                    </div>

                                    <div className="min-w-0 flex-1">
                                        <p className="text-xs font-semibold uppercase tracking-wide text-[#6c7b65]">
                                            Valgt referanse
                                        </p>
                                        <p className="truncate font-semibold text-[#12340d]">
                                            {step.linkedRecipe.title}
                                        </p>
                                    </div>
                                </div>

                                <div className="mt-3 flex gap-2">
                                    <button
                                        type="button"
                                        onClick={() =>
                                            setShowReferencePicker(true)
                                        }
                                        className="rounded-full bg-[#efe9db] px-3 py-2 text-sm font-semibold text-[#12340d] transition hover:bg-[#e4ddce]"
                                    >
                                        Bytt oppskrift
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() =>
                                            onLinkedRecipeChange(step.id, null)
                                        }
                                        className="rounded-full px-3 py-2 text-sm font-semibold text-slate-600 transition hover:bg-slate-100"
                                    >
                                        Fjern
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <button
                                type="button"
                                onClick={() => setShowReferencePicker(true)}
                                className="flex w-full items-center justify-between rounded-2xl border border-dashed border-slate-300 bg-slate-50 px-4 py-3 text-left transition hover:bg-slate-100"
                            >
                                <div>
                                    <p className="font-semibold text-slate-900">
                                        Velg referert oppskrift
                                    </p>
                                    <p className="mt-1 text-xs text-slate-500">
                                        Velg blant oppskriftene til folk du
                                        følger.
                                    </p>
                                </div>
                                <span className="material-symbols-outlined text-slate-600">
                                    arrow_forward
                                </span>
                            </button>
                        )}
                    </div>

                    <div className="mt-3">
                        <div className="mb-2 flex items-center justify-between gap-2">
                            <label className="block text-sm font-semibold text-slate-900">
                                Stegbilde
                            </label>
                            {step.imagePreview || step.imageUrl ? (
                                <button
                                    type="button"
                                    onClick={() => onRemoveImage(step.id)}
                                    className="text-sm text-slate-600 hover:underline"
                                >
                                    Fjern
                                </button>
                            ) : null}
                        </div>

                        <label className="flex h-28 w-full cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed border-slate-300 transition hover:bg-slate-50">
                            <span className="material-symbols-outlined text-slate-700">
                                photo_camera
                            </span>
                            <p className="mt-2 text-sm text-slate-600">
                                Legg til bilde for dette steget
                            </p>
                            <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={(event) =>
                                    onImageChange(step.id, event)
                                }
                            />
                        </label>

                        {step.imagePreview || step.imageUrl ? (
                            <div className="relative mt-3 h-44 overflow-hidden rounded-2xl border border-slate-200">
                                <Image
                                    src={(step.imagePreview || step.imageUrl)!}
                                    alt={`Stegbilde ${index + 1}`}
                                    fill
                                    sizes="100vw"
                                    className="object-cover"
                                    unoptimized={Boolean(step.imagePreview)}
                                />
                            </div>
                        ) : null}
                    </div>
                </div>

                <button
                    type="button"
                    onClick={() => onRemove(step.id)}
                    className="h-10 w-10 grid place-items-center rounded-full hover:bg-slate-100 transition"
                    aria-label="Slett steg"
                >
                    <span className="material-symbols-outlined text-slate-600">
                        delete
                    </span>
                </button>
            </div>

            {showReferencePicker ? (
                <RecipeReferencePickerModal
                    currentUserId={currentUserId}
                    followingIds={followingIds}
                    excludeRecipeId={excludeRecipeId}
                    onClose={() => setShowReferencePicker(false)}
                    onSelect={(linkedRecipe) =>
                        onLinkedRecipeChange(step.id, linkedRecipe)
                    }
                />
            ) : null}
        </div>
    );
}

function SortableIngredientCard(props: {
    item: IngredientItem;
    index: number;
    onChange: (id: string, field: 'name' | 'amount', value: string) => void;
    onRemove: (id: string) => void;
}) {
    const { item, index, onChange, onRemove } = props;
    const nameInputRef = useRef<HTMLInputElement | null>(null);
    const [showAutoIndicator, setShowAutoIndicator] = useState(false);
    const indicatorTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
        null
    );

    useEffect(() => {
        return () => {
            if (indicatorTimeoutRef.current)
                clearTimeout(indicatorTimeoutRef.current);
        };
    }, []);

    const {
        attributes,
        listeners,
        setNodeRef,
        transform,
        transition,
        isDragging,
    } = useSortable({
        id: item.id,
    });

    const style: React.CSSProperties = {
        transform: CSS.Transform.toString(transform),
        transition,
    };

    return (
        <div
            ref={setNodeRef}
            style={style}
            className={`rounded-2xl border border-slate-200 bg-white p-3 ${
                isDragging ? 'shadow-lg ring-2 ring-slate-200' : ''
            }`}
        >
            <div className="flex items-start gap-3">
                <button
                    type="button"
                    className="h-10 w-10 grid place-items-center rounded-full hover:bg-slate-100 transition cursor-grab active:cursor-grabbing"
                    aria-label="Dra for å flytte ingrediens"
                    {...attributes}
                    {...listeners}
                >
                    <span className="material-symbols-outlined text-slate-600">
                        drag_indicator
                    </span>
                </button>

                <div className="flex-1">
                    <label className="block text-sm font-semibold text-slate-900 mb-2">
                        Ingrediens {index + 1}
                    </label>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        <div className="relative">
                            <input
                                type="text"
                                placeholder="Mengde (f.eks. 2 ss / 200 g)"
                                value={item.amount}
                                onChange={(e) => {
                                    const parsed =
                                        normalizeIngredientAmountInput(
                                            e.target.value
                                        );
                                    onChange(
                                        item.id,
                                        'amount',
                                        parsed.formatted
                                    );
                                    if (parsed.isCompleteAmount) {
                                        if (indicatorTimeoutRef.current)
                                            clearTimeout(
                                                indicatorTimeoutRef.current
                                            );
                                        setShowAutoIndicator(true);
                                        indicatorTimeoutRef.current =
                                            setTimeout(() => {
                                                setShowAutoIndicator(false);
                                                indicatorTimeoutRef.current =
                                                    null;
                                            }, 1800);
                                        requestAnimationFrame(() =>
                                            nameInputRef.current?.focus()
                                        );
                                    }
                                }}
                                className="w-full rounded-2xl border border-slate-200 p-3 pr-20 focus:outline-none focus:ring-2 focus:ring-slate-200"
                            />
                            {showAutoIndicator ? (
                                <span className="pointer-events-none absolute right-3 top-1/2 inline-flex -translate-y-1/2 items-center gap-1 rounded-full bg-[#eaf6e5] px-2 py-1 text-[11px] font-semibold text-[#365d2c]">
                                    <span className="material-symbols-outlined text-[14px]">
                                        check
                                    </span>
                                    Auto
                                </span>
                            ) : null}
                        </div>
                        <input
                            ref={nameInputRef}
                            type="text"
                            placeholder="Ingrediens (f.eks. Hvetemel)"
                            value={item.name}
                            onChange={(e) =>
                                onChange(item.id, 'name', e.target.value)
                            }
                            className="w-full p-3 rounded-2xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-200"
                            required
                        />
                    </div>
                </div>

                <button
                    type="button"
                    onClick={() => onRemove(item.id)}
                    className="h-10 w-10 grid place-items-center rounded-full hover:bg-slate-100 transition"
                    aria-label="Slett ingrediens"
                >
                    <span className="material-symbols-outlined text-slate-600">
                        delete
                    </span>
                </button>
            </div>
        </div>
    );
}

const EditRecipePage: React.FC = () => {
    const params = useParams();
    const recipeId = Array.isArray(params.id) ? params.id[0] : params.id;
    const router = useRouter();
    const currentUser = useAuthUser();
    const followingIds = useUserFollowing(currentUser?.uid ?? '');

    const LOCAL_STORAGE_KEY = recipeId
        ? `editRecipeForm_${recipeId}`
        : 'editRecipeForm';

    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [currentStep, setCurrentStep] = useState(0);
    const [saveError, setSaveError] = useState<string | null>(null);
    const [linkIngredients, setLinkIngredients] = useState(false);
    const [newTag, setNewTag] = useState('');
    const [generatingTags, setGeneratingTags] = useState(false);
    const [draftChecked, setDraftChecked] = useState(false);
    const [storedDraft, setStoredDraft] = useState<DraftPayload | null>(null);
    const [sourceUpdatedAtMs, setSourceUpdatedAtMs] = useState<number | null>(
        null
    );
    const hasFetched = useRef(false);

    const [recipeData, setRecipeData] = useState<RecipeData>({
        title: '',
        description: '',
        image: '',
        bgColor: '#ffffff',
        fontStyle: 'sans-serif',
        cookingSteps: [],
        ingredients: [], // legacy
        temperature: '',
        cookingTime: '',
        coverImage: '',
    });

    const [coverImageFile, setCoverImageFile] = useState<File | null>(null);
    const [coverImagePreview, setCoverImagePreview] = useState<string | null>(
        null
    );
    const coverImagePreviewRef = useRef<string | null>(null);
    const cookingStepsRef = useRef<StepWithId[]>([]);
    const newIngredientAmountRef = useRef<HTMLInputElement | null>(null);
    const newIngredientNameRef = useRef<HTMLInputElement | null>(null);
    const ingredientHintTimeoutRef = useRef<ReturnType<
        typeof setTimeout
    > | null>(null);

    // NY: detailed ingredients
    const [ingredientsDetailed, setIngredientsDetailed] = useState<
        IngredientItem[]
    >([]);
    const [newIngredientName, setNewIngredientName] = useState('');
    const [newIngredientAmount, setNewIngredientAmount] = useState('');
    const [showIngredientAmountIndicator, setShowIngredientAmountIndicator] =
        useState(false);

    const [temperature, setTemperature] = useState('');
    const [cookingTime, setCookingTime] = useState('');
    const [portions, setPortions] = useState('');
    const [visibility, setVisibility] = useState<RecipeVisibility>('public');
    const [showCoAuthorPicker, setShowCoAuthorPicker] = useState(false);
    const [selectedCoAuthor, setSelectedCoAuthor] =
        useState<SelectedCoAuthor | null>(null);
    const [initialPendingCoAuthorUid, setInitialPendingCoAuthorUid] =
        useState('');

    const [cookingSteps, setCookingSteps] = useState<StepWithId[]>([]);

    const sensorsSteps = useSensors(
        useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
        useSensor(KeyboardSensor, {
            coordinateGetter: sortableKeyboardCoordinates,
        })
    );

    const sensorsIngredients = useSensors(
        useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
        useSensor(KeyboardSensor, {
            coordinateGetter: sortableKeyboardCoordinates,
        })
    );

    const onDragEndSteps = (event: DragEndEvent) => {
        const { active, over } = event;
        if (!over || active.id === over.id) return;

        setCookingSteps((prev) => {
            const oldIndex = prev.findIndex((s) => s.id === active.id);
            const newIndex = prev.findIndex((s) => s.id === over.id);
            if (oldIndex === -1 || newIndex === -1) return prev;
            return arrayMove(prev, oldIndex, newIndex);
        });
    };

    const onDragEndIngredients = (event: DragEndEvent) => {
        const { active, over } = event;
        if (!over || active.id === over.id) return;

        setIngredientsDetailed((prev) => {
            const oldIndex = prev.findIndex((s) => s.id === active.id);
            const newIndex = prev.findIndex((s) => s.id === over.id);
            if (oldIndex === -1 || newIndex === -1) return prev;
            return arrayMove(prev, oldIndex, newIndex);
        });
    };

    const showIngredientHint = (visible: boolean) => {
        if (ingredientHintTimeoutRef.current)
            clearTimeout(ingredientHintTimeoutRef.current);
        setShowIngredientAmountIndicator(visible);
        if (!visible) return;
        ingredientHintTimeoutRef.current = setTimeout(() => {
            setShowIngredientAmountIndicator(false);
            ingredientHintTimeoutRef.current = null;
        }, 1800);
    };

    const hydrateFromDraft = (draft: DraftPayload) => {
        if (draft.recipeData) {
            setRecipeData(sanitizeRecipeData(draft.recipeData));
        }

        if (draft.ingredientsDetailed && draft.ingredientsDetailed.length > 0) {
            setIngredientsDetailed(
                draft.ingredientsDetailed.map((x) => ({
                    id: x.id || makeId(),
                    name: x.name ?? '',
                    amount: x.amount ?? '',
                }))
            );
        } else if (draft.ingredients && draft.ingredients.length > 0) {
            setIngredientsDetailed(toIngredientItemsFromStrings(draft.ingredients));
        } else if (
            draft.recipeData?.ingredients &&
            draft.recipeData.ingredients.length > 0
        ) {
            setIngredientsDetailed(
                toIngredientItemsFromStrings(draft.recipeData.ingredients)
            );
        } else {
            setIngredientsDetailed([]);
        }

        setTemperature(draft.temperature ?? draft.recipeData?.temperature ?? '');
        setCookingTime(draft.cookingTime ?? draft.recipeData?.cookingTime ?? '');
        setPortions(draft.portions ?? draft.recipeData?.portions ?? '');
        setVisibility(
            draft.recipeData?.visibility === 'private' ? 'private' : 'public'
        );
        setLinkIngredients(Boolean(draft.linkIngredients ?? draft.cookingSteps?.some((step) => step.ingredientMentions?.length)));

        const loadedSteps = draft.cookingSteps ?? [];
        setCookingSteps(
            loadedSteps.map((s) => {
                const storedImage = getStoredStepImage(s);
                return {
                    ...s,
                    id: s.id || makeId(),
                    imageUrl: s.imageUrl?.trim() || storedImage,
                    linkedRecipe: s.linkedRecipe,
                    imagePreview: storedImage || null,
                    imageFile: null,
                };
            })
        );

        setNewIngredientName(draft.newIngredientName ?? '');
        setNewIngredientAmount(draft.newIngredientAmount ?? '');

        const prev = draft.coverImagePreview ?? null;
        setCoverImagePreview(prev && !prev.startsWith('blob:') ? prev : null);
        setSelectedCoAuthor(draft.selectedCoAuthor ?? null);
        setInitialPendingCoAuthorUid(
            draft.selectedCoAuthor?.status === 'pending'
                ? draft.selectedCoAuthor.uid
                : ''
        );
    };

    const hydrateFromRecipe = async (data: RecipeDoc) => {
        const acceptedCoAuthor = Array.isArray(data.coAuthors)
            ? data.coAuthors[0]
            : undefined;
        const pendingCoAuthorUid = Array.isArray(data.pendingCoAuthorInviteIds)
            ? data.pendingCoAuthorInviteIds[0] ?? ''
            : '';

        let nextSelectedCoAuthor: SelectedCoAuthor | null = null;

        if (acceptedCoAuthor?.uid) {
            nextSelectedCoAuthor = {
                uid: acceptedCoAuthor.uid,
                name: acceptedCoAuthor.name?.trim() || 'Kokk uten navn',
                photoURL: acceptedCoAuthor.photoURL?.trim() || '',
                status: 'accepted',
            };
        } else if (pendingCoAuthorUid) {
            const usersMap = await fetchManyUsers([pendingCoAuthorUid]);
            const pendingUser = usersMap[pendingCoAuthorUid];
            nextSelectedCoAuthor = {
                uid: pendingCoAuthorUid,
                name: pendingUser?.name?.trim() || 'Kokk uten navn',
                photoURL: pendingUser?.photoURL?.trim() || '',
                status: 'pending',
            };
        }

        setRecipeData(sanitizeRecipeData(data));

        if (
            Array.isArray(data.ingredientsDetailed) &&
            data.ingredientsDetailed.length > 0
        ) {
            setIngredientsDetailed(
                data.ingredientsDetailed.map((x) => ({
                    id: x.id || makeId(),
                    name: x.name ?? '',
                    amount: x.amount ?? '',
                }))
            );
        } else {
            const legacy = data.ingredients ?? [];
            setIngredientsDetailed(toIngredientItemsFromStrings(legacy));
        }

        setTemperature(data.temperature ?? '');
        setCookingTime(data.cookingTime ?? '');
        setPortions(data.portions ?? '');
        setVisibility(data.visibility === 'private' ? 'private' : 'public');
        setLinkIngredients(Boolean(data.cookingSteps?.some((step) => step.ingredientMentions?.length)));

        const steps = (data.cookingSteps ?? []).map((s) => ({
            ...s,
            id: makeId(),
            imageUrl: s.imageUrl?.trim() || '',
            linkedRecipe: s.linkedRecipe,
            imagePreview: s.imageUrl?.trim() || null,
            imageFile: null,
        }));
        setCookingSteps(steps);
        setSelectedCoAuthor(nextSelectedCoAuthor);
        setInitialPendingCoAuthorUid(pendingCoAuthorUid);
        setNewIngredientName('');
        setNewIngredientAmount('');
        setCoverImagePreview(null);
    };

    // 1) Sjekk localStorage først
    useEffect(() => {
        if (!recipeId) return;

        const raw = localStorage.getItem(LOCAL_STORAGE_KEY);
        if (!raw) {
            setDraftChecked(true);
            return;
        }

        try {
            const draft = JSON.parse(raw) as DraftPayload;

            if (!isMeaningfulDraft(draft)) {
                localStorage.removeItem(LOCAL_STORAGE_KEY);
                setDraftChecked(true);
                return;
            }

            setStoredDraft(draft);
            setDraftChecked(true);
        } catch {
            localStorage.removeItem(LOCAL_STORAGE_KEY);
            setDraftChecked(true);
        }
    }, [recipeId, LOCAL_STORAGE_KEY]);

    // 2) Hent fra Firestore og bruk draft bare hvis det matcher samme serverversjon
    useEffect(() => {
        if (!recipeId) return;
        if (!draftChecked) return;
        if (hasFetched.current) return;

        const fetchRecipe = async () => {
            try {
                const recipeSnap = await getDoc(
                    doc(firestore, 'recipes', recipeId)
                );
                if (!recipeSnap.exists()) return;

                const data = recipeSnap.data() as RecipeDoc;
                const serverUpdatedAtMs = getUpdatedAtMs(data.updatedAt);
                setSourceUpdatedAtMs(serverUpdatedAtMs);

                const canUseStoredDraft =
                    storedDraft &&
                    isMeaningfulDraft(storedDraft) &&
                    storedDraft.sourceUpdatedAtMs === serverUpdatedAtMs;

                if (canUseStoredDraft) {
                    hydrateFromDraft(storedDraft);
                } else {
                    if (storedDraft) {
                        localStorage.removeItem(LOCAL_STORAGE_KEY);
                        setStoredDraft(null);
                    }
                    await hydrateFromRecipe(data);
                }
            } finally {
                setLoading(false);
                hasFetched.current = true;
            }
        };

        void fetchRecipe();
    }, [recipeId, draftChecked, storedDraft, LOCAL_STORAGE_KEY]);

    // cleanup blob preview
    useEffect(() => {
        coverImagePreviewRef.current = coverImagePreview;
    }, [coverImagePreview]);

    useEffect(() => {
        cookingStepsRef.current = cookingSteps;
    }, [cookingSteps]);

    useEffect(() => {
        return () => {
            if (ingredientHintTimeoutRef.current)
                clearTimeout(ingredientHintTimeoutRef.current);
            revokeBlobUrl(coverImagePreviewRef.current);
            cookingStepsRef.current.forEach((step) =>
                revokeBlobUrl(step.imagePreview)
            );
        };
    }, []);

    // Persist draft (ikke lagre blob preview)
    useEffect(() => {
        if (!recipeId) return;
        if (!draftChecked || loading) return;

        const payload: DraftPayload = {
            recipeData: {
                ...recipeData,
                ingredients: ingredientsDetailed
                    .map((x) => x.name)
                    .filter(Boolean),
                temperature,
                cookingTime,
                visibility,
                    cookingSteps: cookingSteps.map((s) => ({
                        title: s.title,
                        description: s.description,
                        imageUrl: getStoredStepImage(s),
                        linkedRecipe: s.linkedRecipe,
                        ingredientMentions: s.ingredientMentions,
                    })),
            },
            ingredientsDetailed,
            ingredients: ingredientsDetailed.map((x) => x.name).filter(Boolean),

            portions,
            temperature,
            cookingTime,

            cookingSteps: cookingSteps.map((s) => ({
                id: s.id,
                title: s.title,
                description: s.description,
                imageUrl: getStoredStepImage(s),
                linkedRecipe: s.linkedRecipe,
                ingredientMentions: s.ingredientMentions,
                imagePreview: getStoredStepImage(s) || null,
            })),
            newIngredientName,
            newIngredientAmount,
            coverImagePreview: null,
            selectedCoAuthor,
            sourceUpdatedAtMs,
            linkIngredients,
        };

        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(payload));
    }, [
        recipeId,
        LOCAL_STORAGE_KEY,
        draftChecked,
        loading,
        recipeData,
        ingredientsDetailed,
        temperature,
        cookingTime,
        visibility,
        cookingSteps,
        portions,
        newIngredientName,
        newIngredientAmount,
        selectedCoAuthor,
        sourceUpdatedAtMs,
        linkIngredients,
    ]);

    const setTitle = (v: string) => setRecipeData((p) => ({ ...p, title: v }));
    const setDescription = (v: string) =>
        setRecipeData((p) => ({ ...p, description: v }));

    const handleAddIngredient = () => {
        const name = normalizeIngredientName(newIngredientName);
        const amount = normalizeIngredientAmount(newIngredientAmount);
        if (!name) return;

        setIngredientsDetailed((prev) => [
            ...prev,
            { id: makeId(), name, amount },
        ]);
        setNewIngredientName('');
        setNewIngredientAmount('');
        showIngredientHint(false);
        requestAnimationFrame(() => newIngredientAmountRef.current?.focus());
    };

    const handleIngredientChange = (
        id: string,
        field: 'name' | 'amount',
        value: string
    ) => {
        setIngredientsDetailed((prev) =>
            prev.map((x) => (x.id === id ? { ...x, [field]: value } : x))
        );
    };

    const handleRemoveIngredient = (id: string) => {
        setIngredientsDetailed((prev) => prev.filter((x) => x.id !== id));
    };

    const handleAddStep = () => {
        setCookingSteps((prev) => [
            ...prev,
            {
                id: makeId(),
                title: '',
                description: '',
                imageUrl: '',
                linkedRecipe: undefined,
                imagePreview: null,
                imageFile: null,
            },
        ]);
    };

    const handleStepChange = (
        stepId: string,
        field: 'title' | 'description',
        value: string
    ) => {
        setCookingSteps((prev) =>
            prev.map((s) => (s.id === stepId ? { ...s, [field]: value } : s))
        );
    };

    const handleLinkedRecipeChange = (
        stepId: string,
        linkedRecipe: StepWithId['linkedRecipe'] | null
    ) => {
        setCookingSteps((prev) =>
            prev.map((step) => {
                return {
                    ...step,
                    ...(step.id === stepId
                        ? { linkedRecipe: linkedRecipe ?? undefined }
                        : {}),
                };
            })
        );
    };

    const handleRemoveStep = (stepId: string) => {
        setCookingSteps((prev) => {
            const step = prev.find((s) => s.id === stepId);
            revokeBlobUrl(step?.imagePreview);
            return prev.filter((s) => s.id !== stepId);
        });
    };

    const handleStepImageChange = (
        stepId: string,
        e: React.ChangeEvent<HTMLInputElement>
    ) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (!file) return;

        setCookingSteps((prev) =>
            prev.map((step) => {
                if (step.id !== stepId) return step;
                revokeBlobUrl(step.imagePreview);
                return {
                    ...step,
                    imageFile: file,
                    imagePreview: URL.createObjectURL(file),
                };
            })
        );
    };

    const handleRemoveStepImage = (stepId: string) => {
        setCookingSteps((prev) =>
            prev.map((step) => {
                if (step.id !== stepId) return step;
                revokeBlobUrl(step.imagePreview);
                return {
                    ...step,
                    imageFile: null,
                    imagePreview: null,
                    imageUrl: '',
                };
            })
        );
    };

    const handleImageChange = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        revokeBlobUrl(coverImagePreviewRef.current);
        setCoverImageFile(file);
        const previewUrl = URL.createObjectURL(file);
        setCoverImagePreview(previewUrl);
    };

    const trimmedTitle = useMemo(
        () => (recipeData.title ?? '').trim(),
        [recipeData.title]
    );

    const tags = recipeData.tags ?? [];
    const addTag = (value: string) => {
        const tag = value.trim();
        if (!tag) return;
        setRecipeData((data) => ({
            ...data,
            tags: data.tags?.some((item) => item.toLowerCase() === tag.toLowerCase())
                ? data.tags
                : [...(data.tags ?? []), tag].slice(0, 12),
        }));
        setNewTag('');
    };
    const removeTag = (tag: string) =>
        setRecipeData((data) => ({ ...data, tags: (data.tags ?? []).filter((item) => item !== tag) }));

    const generateTags = async () => {
        if (generatingTags) return;
        setGeneratingTags(true);
        try {
            const response = await fetch('/api/generate-tags', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    title: recipeData.title,
                    description: recipeData.description,
                    ingredientsDetailed,
                    cookingSteps,
                }),
            });
            const result = (await response.json()) as { tags?: string[]; error?: string };
            if (!response.ok) throw new Error(result.error || 'Kunne ikke foreslå tagger.');
            if (Array.isArray(result.tags)) setRecipeData((data) => ({ ...data, tags: result.tags }));
        } catch (error) {
            setSaveError(error instanceof Error ? error.message : 'Kunne ikke foreslå tagger.');
        } finally {
            setGeneratingTags(false);
        }
    };

    const goToStep = (step: number) => {
        setSaveError(null);
        setCurrentStep(Math.max(0, Math.min(step, RECIPE_EDITOR_STEPS.length - 1)));
        window.scrollTo({ top: 0, behavior: 'smooth' });
    };

    const next = () => {
        if (currentStep === 0 && !trimmedTitle) return setSaveError('Gi oppskriften et navn før du går videre.');
        if (currentStep === 2 && !ingredientsDetailed.some((item) => item.name.trim())) return setSaveError('Legg til minst én ingrediens.');
        if (currentStep === 3 && !cookingSteps.some((step) => step.description.trim())) return setSaveError('Beskriv minst ett steg i fremgangsmåten.');
        goToStep(currentStep + 1);
    };

    const toggleIngredientLinks = async (enabled: boolean) => {
        setLinkIngredients(enabled);
        if (!enabled) {
            setCookingSteps((steps) => steps.map((step) => {
                const next = { ...step };
                delete next.ingredientMentions;
                return next;
            }));
            return;
        }
        const mentions = await generateStepIngredientMentions({ ingredientsDetailed, cookingSteps });
        setCookingSteps((steps) => steps.map((step, index) => ({
            ...step,
            ingredientMentions: mentions[index] || [],
        })));
    };

    const handleSubmit = async () => {
        if (saving || currentStep !== RECIPE_EDITOR_STEPS.length - 1) return;
        const user = auth.currentUser;
        if (!user) return setSaveError('Logg inn før du lagrer.');
        if (!recipeId) return;
        if (!trimmedTitle) return setSaveError('Gi oppskriften et navn.');
        if (!ingredientsDetailed.some((item) => item.name.trim())) return setSaveError('Legg til minst én ingrediens.');
        if (!cookingSteps.some((step) => step.description.trim())) return setSaveError('Beskriv minst ett steg i fremgangsmåten.');

        setSaveError(null);
        setSaving(true);
        try {
        let coverImageUrl = recipeData.coverImage || '';

        if (coverImageFile) {
            const imageRef = ref(
                storage,
                `recipe-covers/${user.uid}-${Date.now()}-${coverImageFile.name}`
            );
            const snapshot = await uploadBytes(
                    imageRef,
                    await compressImage(coverImageFile)
                );
            coverImageUrl = await getDownloadURL(snapshot.ref);
        }

        const stepsForDb: CookingStep[] = await Promise.all(
            cookingSteps.filter((step) => step.description.trim()).map(async (s, index) => {
                let imageUrl = s.imageUrl?.trim() || getStoredStepImage(s);

                if (s.imageFile) {
                    const imageRef = ref(
                        storage,
                        `recipe-steps/${user.uid}/${recipeId}/${Date.now()}-${index}-${s.imageFile.name}`
                    );
                    const snapshot = await uploadBytes(
                            imageRef,
                            await compressImage(s.imageFile)
                        );
                    imageUrl = await getDownloadURL(snapshot.ref);
                }

                return {
                    title: s.title.trim(),
                    description: s.description.trim(),
                    imageUrl: imageUrl || '',
                    ...(linkIngredients && s.ingredientMentions?.length
                        ? { ingredientMentions: s.ingredientMentions }
                        : {}),
                    ...(s.linkedRecipe?.id
                        ? {
                              linkedRecipe: {
                                  id: s.linkedRecipe.id,
                                  title: s.linkedRecipe.title,
                                  coverImage: s.linkedRecipe.coverImage || '',
                              },
                          }
                        : {}),
                };
            })
        );

        const ingredientsForDb = ingredientsDetailed
            .map((x) => ({
                name: normalizeIngredientName(x.name),
                amount: normalizeIngredientAmount(x.amount),
            }))
            .filter((x) => x.name.length > 0);

        const nextCoAuthors =
            selectedCoAuthor?.status === 'accepted'
                ? [
                      {
                          uid: selectedCoAuthor.uid,
                          name: selectedCoAuthor.name,
                          photoURL: selectedCoAuthor.photoURL || '',
                      },
                  ]
                : [];
        const nextCoAuthorIds =
            selectedCoAuthor?.status === 'accepted'
                ? [selectedCoAuthor.uid]
                : [];
        const nextPendingCoAuthorInviteIds =
            selectedCoAuthor?.status === 'pending'
                ? [selectedCoAuthor.uid]
                : [];
            await updateDoc(doc(firestore, 'recipes', recipeId), {
                title: trimmedTitle,
                description: recipeData.description.trim(),
                image: recipeData.image,
                bgColor: recipeData.bgColor,
                fontStyle: recipeData.fontStyle,
                // legacy
                ingredients: ingredientsForDb.map((x) => `${x.amount} ${x.name}`.trim()),
                // ny
                ingredientsDetailed: ingredientsForDb,

                temperature,
                cookingTime,
                portions,
                visibility,
                cookingSteps: stepsForDb,
                tags,
                coverImage: coverImageUrl,
                coAuthors: nextCoAuthors,
                coAuthorIds: nextCoAuthorIds,
                pendingCoAuthorInviteIds: nextPendingCoAuthorInviteIds,
                updatedAt: serverTimestamp(),
            });

            if (
                selectedCoAuthor?.status === 'pending' &&
                selectedCoAuthor.uid !== initialPendingCoAuthorUid
            ) {
                try {
                    await createCoAuthorInviteNotification({
                        actorId: user.uid,
                        actorName: currentUser?.displayName?.trim() || 'En kokk',
                        actorPhotoURL: currentUser?.photoURL || '',
                        inviteeId: selectedCoAuthor.uid,
                        recipeId,
                        recipeTitle: trimmedTitle,
                    });
                } catch (error) {
                    console.error('Could not send co-author invitation:', error);
                    alert('Oppskriften ble lagret, men invitasjonen kunne ikke sendes.');
                }
            }

            localStorage.removeItem(LOCAL_STORAGE_KEY);
            router.replace(`/recipe/${recipeId}`);
        } catch (error) {
            console.error('Error updating recipe:', error);
            setSaveError(error instanceof Error ? error.message : 'Kunne ikke lagre oppskriften. Prøv igjen.');
        } finally {
            setSaving(false);
        }
    };

    if (loading) return <div className="p-4">Laster inn oppskrift...</div>;

    return (
        <div className="min-h-screen">
            {showCoAuthorPicker ? (
                <CoAuthorPickerModal
                    followingIds={followingIds}
                    selectedUid={selectedCoAuthor?.uid}
                    onClose={() => setShowCoAuthorPicker(false)}
                    onSelect={(user) =>
                        setSelectedCoAuthor((prev) =>
                            prev?.uid === user.uid && prev.status === 'accepted'
                                ? prev
                                : {
                                      ...user,
                                      status: 'pending',
                                  }
                        )
                    }
                />
            ) : null}

            <div className="mx-auto max-w-xl px-4 py-6 pb-28">
                <RecipeEditorHeader step={currentStep} mode="edit" />
                <form
                    id="edit-recipe-form"
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (currentStep !== RECIPE_EDITOR_STEPS.length - 1) next();
                    }}
                    className="space-y-4"
                    noValidate
                >
                    {/* Basic info */}
                    <div hidden={currentStep !== 0 && currentStep !== 5} className="rounded-2xl border border-slate-200 bg-white shadow-sm p-4">
                        <div hidden={currentStep !== 0}>
                        <label className="block text-sm font-semibold text-slate-900 mb-2">
                            Navn på oppskriften
                        </label>
                        <input
                            type="text"
                            placeholder="F.eks. mammas lasagne"
                            value={recipeData.title}
                            onChange={(e) => setTitle(e.target.value)}
                            className="w-full p-3 rounded-2xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-200"
                        />

                        <label className="block text-sm font-semibold text-slate-900 mt-4 mb-2">
                            Beskrivelse
                        </label>
                        <textarea
                            placeholder="Fortell litt om retten..."
                            value={recipeData.description}
                            onChange={(e) => setDescription(e.target.value)}
                            className="w-full min-h-[120px] p-3 rounded-2xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-200"
                        />
                        </div>

                        <div hidden={currentStep !== 5}>
                        <label className="mt-4 flex items-center justify-between rounded-2xl border border-slate-200 px-4 py-3 text-sm text-slate-700">
                            <div>
                                <p className="font-semibold text-slate-900">Koble ingredienser til steg (AI)</p>
                                <p className="mt-1 text-xs text-slate-600">Marker hvilke ingredienser hvert steg bruker.</p>
                            </div>
                            <input
                                type="checkbox"
                                checked={linkIngredients}
                                onChange={(e) => void toggleIngredientLinks(e.target.checked)}
                                className="h-5 w-5 accent-[#12340d]"
                            />
                        </label>

                        <label className="mt-4 flex items-center justify-between rounded-2xl border border-slate-200 px-4 py-3 text-sm text-slate-700">
                            <div>
                                <p className="font-semibold text-slate-900">
                                    Offentlig oppskrift
                                </p>
                                <p className="mt-1 text-xs text-slate-600">
                                    {visibility === 'public'
                                        ? 'Alle kan oppdage oppskriften din.'
                                        : 'Bare du, medforfattere og følgerne dine kan se oppskriften.'}
                                </p>
                            </div>
                            <span className="relative inline-flex items-center">
                                <input
                                    type="checkbox"
                                    checked={visibility === 'public'}
                                    onChange={(e) =>
                                        setVisibility(
                                            e.target.checked
                                                ? 'public'
                                                : 'private'
                                        )
                                    }
                                    className="peer sr-only"
                                />
                                <span className="h-7 w-12 rounded-full bg-slate-300 transition-colors duration-200 peer-checked:bg-[var(--accent)]" />
                                <span className="pointer-events-none absolute left-1 top-1 h-5 w-5 rounded-full bg-white shadow-sm transition-transform duration-200 peer-checked:translate-x-5" />
                            </span>
                        </label>

                        <div className="mt-4 rounded-2xl border border-slate-200 px-4 py-4">
                            <div className="flex items-start justify-between gap-3">
                                <div>
                                    <p className="font-semibold text-slate-900">
                                        Medforfatter
                                    </p>
                                    <p className="mt-1 text-xs text-slate-600">
                                        Inviter eller bytt ut medforfatter fra
                                        kokkene du følger.
                                    </p>
                                </div>

                                <button
                                    type="button"
                                    onClick={() => setShowCoAuthorPicker(true)}
                                    className="rounded-full bg-slate-100 px-3 py-2 text-sm font-semibold text-slate-800 transition hover:bg-slate-200"
                                >
                                    {selectedCoAuthor ? 'Bytt' : 'Velg kokk'}
                                </button>
                            </div>

                            {selectedCoAuthor ? (
                                <div className="mt-4 flex items-center gap-3 rounded-2xl bg-[#fbfaf4] p-3">
                                    <div className="relative flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-full bg-[#e5e5d7]">
                                        {selectedCoAuthor.photoURL ? (
                                            <Image
                                                src={selectedCoAuthor.photoURL}
                                                alt={selectedCoAuthor.name}
                                                fill
                                                sizes="48px"
                                                className="object-cover"
                                            />
                                        ) : (
                                            <span className="text-lg">
                                                👩‍🍳
                                            </span>
                                        )}
                                    </div>

                                    <div className="min-w-0 flex-1">
                                        <p className="truncate font-semibold text-[#12340d]">
                                            {selectedCoAuthor.name}
                                        </p>
                                        <p className="mt-1 text-xs text-slate-600">
                                            {selectedCoAuthor.status ===
                                            'accepted'
                                                ? 'Er allerede medforfatter.'
                                                : 'Venter på svar på invitasjonen.'}
                                        </p>
                                    </div>

                                    <button
                                        type="button"
                                        onClick={() => setSelectedCoAuthor(null)}
                                        className="rounded-full px-3 py-2 text-sm font-semibold text-slate-600 transition hover:bg-slate-100"
                                    >
                                        Fjern
                                    </button>
                                </div>
                            ) : (
                                <p className="mt-4 text-sm text-slate-500">
                                    Ingen medforfatter valgt.
                                </p>
                            )}
                        </div>
                        </div>
                    </div>

                    {/* Cover */}
                    <div hidden={currentStep !== 0} className="rounded-2xl border border-slate-200 bg-white shadow-sm p-4">
                        <RecipeCoverPicker
                            image={coverImagePreview || recipeData.coverImage}
                            onChange={handleImageChange}
                            onRemove={() => {
                                revokeBlobUrl(coverImagePreviewRef.current);
                                setCoverImageFile(null);
                                setCoverImagePreview(null);
                                setRecipeData((data) => ({ ...data, coverImage: '' }));
                            }}
                        />
                    </div>

                    {/* Ingredients + meta */}
                    <div hidden={currentStep !== 1 && currentStep !== 2} className="rounded-2xl border border-slate-200 bg-white shadow-sm p-4">
                        <div hidden={currentStep !== 2}>
                        <h2 className="text-base font-semibold text-slate-900 mb-3">
                            Ingredienser
                        </h2>

                        {/* sortable list */}
                        <div className="mt-4">
                            <DndContext
                                sensors={sensorsIngredients}
                                collisionDetection={closestCenter}
                                onDragEnd={onDragEndIngredients}
                            >
                                <SortableContext
                                    items={ingredientsDetailed.map((x) => x.id)}
                                    strategy={verticalListSortingStrategy}
                                >
                                    <div className="space-y-3">
                                        {ingredientsDetailed.map(
                                            (item, index) => (
                                                <SortableIngredientCard
                                                    key={item.id}
                                                    item={item}
                                                    index={index}
                                                    onChange={
                                                        handleIngredientChange
                                                    }
                                                    onRemove={
                                                        handleRemoveIngredient
                                                    }
                                                />
                                            )
                                        )}

                                        {ingredientsDetailed.length === 0 && (
                                            <p className="text-slate-600">
                                                Ingrediensene dukker opp her.
                                                Legg dem til én etter én, og dra
                                                for å sortere.
                                            </p>
                                        )}
                                    </div>
                                </SortableContext>
                            </DndContext>
                        </div>

                        <div className="mt-4 rounded-2xl border border-dashed border-slate-300 bg-slate-50/70 p-3">
                            <div className="mb-2 flex items-center gap-2">
                                <span className="material-symbols-outlined text-slate-700">
                                    playlist_add
                                </span>
                                <h3 className="text-sm font-semibold text-slate-900">
                                    Legg til neste ingrediens
                                </h3>
                            </div>

                            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                                <div className="relative">
                                    <input
                                        ref={newIngredientAmountRef}
                                        type="text"
                                        placeholder="Mengde (f.eks. 2ss, 1dl, 200g)"
                                        value={newIngredientAmount}
                                        onChange={(e) => {
                                            const parsed =
                                                normalizeIngredientAmountInput(
                                                    e.target.value
                                                );
                                            setNewIngredientAmount(
                                                parsed.formatted
                                            );
                                            if (parsed.isCompleteAmount) {
                                                showIngredientHint(true);
                                                requestAnimationFrame(() =>
                                                    newIngredientNameRef.current?.focus()
                                                );
                                            }
                                        }}
                                        className="w-full rounded-2xl border border-slate-200 p-3 pr-20 focus:outline-none focus:ring-2 focus:ring-slate-200"
                                        onKeyDown={(e) => {
                                            if (e.key === 'Enter') {
                                                e.preventDefault();
                                                newIngredientNameRef.current?.focus();
                                            }
                                        }}
                                    />
                                    {showIngredientAmountIndicator ? (
                                        <span className="pointer-events-none absolute right-3 top-1/2 inline-flex -translate-y-1/2 items-center gap-1 rounded-full bg-[#eaf6e5] px-2 py-1 text-[11px] font-semibold text-[#365d2c]">
                                            <span className="material-symbols-outlined text-[14px]">
                                                check
                                            </span>
                                            Auto
                                        </span>
                                    ) : null}
                                </div>
                                <input
                                    ref={newIngredientNameRef}
                                    type="text"
                                    placeholder="Ingrediens (f.eks. Hvetemel)"
                                    value={newIngredientName}
                                    onChange={(e) =>
                                        setNewIngredientName(e.target.value)
                                    }
                                    className="w-full rounded-2xl border border-slate-200 p-3 focus:outline-none focus:ring-2 focus:ring-slate-200"
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                            e.preventDefault();
                                            handleAddIngredient();
                                        }
                                    }}
                                />
                            </div>

                            <button
                                type="button"
                                onClick={handleAddIngredient}
                                className="mt-4 inline-flex items-center gap-2 rounded-full bg-slate-100 px-4 py-2 font-semibold text-slate-800 transition hover:bg-slate-200 disabled:opacity-50"
                                disabled={!newIngredientName.trim()}
                            >
                                <span className="material-symbols-outlined text-base">
                                    add
                                </span>
                                Legg til ingrediens
                            </button>
                        </div>

                        </div>
                        <div hidden={currentStep !== 1}>
                        <h2 className="mb-4 text-base font-semibold text-slate-900">Litt praktisk</h2>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mt-6 ">
                            <div>
                                <label className="block text-sm font-semibold text-slate-900 mb-2">
                                    Temperatur
                                </label>
                                <input
                                    type="text"
                                    placeholder="f.eks. 200°C"
                                    value={temperature}
                                    onChange={(e) =>
                                        setTemperature(e.target.value)
                                    }
                                    className="w-full p-3 rounded-2xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-200"
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-semibold text-slate-900 mb-2">
                                    Koketid
                                </label>
                                <input
                                    type="text"
                                    placeholder="f.eks. 45 minutter"
                                    value={cookingTime}
                                    onChange={(e) =>
                                        setCookingTime(e.target.value)
                                    }
                                    className="w-full p-3 rounded-2xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-200"
                                />
                            </div>
                            <div>
                                <label className="block text-sm font-semibold text-slate-900 mb-2">
                                    Porsjoner
                                </label>
                                <input
                                    type="text"
                                    placeholder="f.eks. 4"
                                    value={portions}
                                    onChange={(e) =>
                                        setPortions(e.target.value)
                                    }
                                    className="w-full p-3 rounded-2xl border border-slate-200 focus:outline-none focus:ring-2 focus:ring-slate-200"
                                />
                            </div>
                        </div>
                        </div>
                    </div>

                    {/* Steps */}
                    <div hidden={currentStep !== 3} className="rounded-2xl border border-slate-200 bg-white shadow-sm p-4">
                        <div className="flex items-center justify-between mb-3">
                            <h2 className="text-base font-semibold text-slate-900">
                                Steg
                            </h2>
                            <button
                                type="button"
                                onClick={handleAddStep}
                                className="inline-flex items-center gap-2 px-3 py-2 rounded-full bg-slate-100 text-slate-800 font-semibold hover:bg-slate-200 transition"
                            >
                                <span className="material-symbols-outlined text-base">
                                    add
                                </span>
                                Legg til
                            </button>
                        </div>

                        <DndContext
                            sensors={sensorsSteps}
                            collisionDetection={closestCenter}
                            onDragEnd={onDragEndSteps}
                        >
                            <SortableContext
                                items={cookingSteps.map((s) => s.id)}
                                strategy={verticalListSortingStrategy}
                            >
                                <div className="space-y-3">
                                    {cookingSteps.map((step, index) => (
                                        <SortableStepCard
                                            key={step.id}
                                            step={step}
                                            index={index}
                                            currentUserId={
                                                currentUser?.uid ?? ''
                                            }
                                            followingIds={followingIds}
                                            excludeRecipeId={recipeId}
                                            onChange={handleStepChange}
                                            onLinkedRecipeChange={
                                                handleLinkedRecipeChange
                                            }
                                            onImageChange={
                                                handleStepImageChange
                                            }
                                            onRemoveImage={
                                                handleRemoveStepImage
                                            }
                                            onRemove={handleRemoveStep}
                                        />
                                    ))}

                                    {cookingSteps.length === 0 && (
                                        <p className="text-slate-600">
                                            Ingen steg ennå — trykk{' '}
                                            <span className="font-semibold">
                                                Legg til
                                            </span>
                                            .
                                        </p>
                                    )}
                                </div>
                            </SortableContext>
                        </DndContext>
                    </div>

                    <div hidden={currentStep !== 4} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                        <div className="mb-4 flex items-center justify-between gap-3">
                            <h2 className="text-base font-semibold text-slate-900">Tagger</h2>
                            <button
                                type="button"
                                onClick={() => void generateTags()}
                                disabled={generatingTags}
                                className="brown-button rounded-full px-3 py-2 text-sm font-semibold disabled:opacity-50"
                            >
                                {generatingTags ? 'Finner tagger…' : 'Foreslå tagger med AI'}
                            </button>
                        </div>
                        <div className="flex gap-2">
                            <input
                                value={newTag}
                                onChange={(event) => setNewTag(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.key === 'Enter') {
                                        event.preventDefault();
                                        addTag(newTag);
                                    }
                                }}
                                placeholder="Legg til egen tagg (f.eks. middag)"
                                className="min-w-0 flex-1 rounded-2xl border border-slate-200 p-3"
                            />
                            <button type="button" onClick={() => addTag(newTag)} disabled={!newTag.trim()} className="rounded-full bg-slate-100 px-3 font-semibold text-slate-800 disabled:opacity-50">
                                Legg til
                            </button>
                        </div>
                        <div className="mt-4 flex flex-wrap gap-2">
                            {tags.length ? tags.map((tag) => (
                                <button key={tag} type="button" onClick={() => removeTag(tag)} className="rounded-full bg-slate-100 px-3 py-1.5 text-sm font-semibold text-slate-800" aria-label={`Fjern tagg ${tag}`}>
                                    #{tag} ×
                                </button>
                            )) : <p className="text-sm text-slate-600">Ingen tagger ennå.</p>}
                        </div>
                    </div>
                    {currentStep === 6 ? (
                        <RecipeEditorReview
                            coverImage={coverImagePreview || recipeData.coverImage}
                            title={recipeData.title}
                            description={recipeData.description}
                            ingredientCount={ingredientsDetailed.filter((item) => item.name.trim()).length}
                            stepCount={cookingSteps.filter((step) => step.description.trim()).length}
                            visibility={visibility}
                            mode="edit"
                        />
                    ) : null}
                </form>
                <RecipeEditorNavigation
                    step={currentStep}
                    mode="edit"
                    busy={saving}
                    error={saveError}
                    onBack={() => goToStep(currentStep - 1)}
                    onNext={next}
                    onPublish={() => void handleSubmit()}
                />
            </div>
        </div>
    );
};

export default EditRecipePage;
