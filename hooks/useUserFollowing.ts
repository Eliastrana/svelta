'use client';
import { useQuery } from '@tanstack/react-query';
import { fetchUserData } from '@/helpers/fetchUserData';

const NOBODY: string[] = [];

/** Shows the cached list at once, and refreshes it in the background. */
export function useUserFollowing(uid: string): string[] {
    const { data } = useQuery({
        queryKey: ['viewerFollowing', uid],
        queryFn: async () => (await fetchUserData(uid))?.following ?? NOBODY,
        enabled: Boolean(uid),
        staleTime: 0,
    });

    return data ?? NOBODY;
}
