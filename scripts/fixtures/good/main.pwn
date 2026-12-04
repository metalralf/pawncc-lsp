#include "helper.inc"

public OnGameModeInit()
{
	new unusedTint[] = "{FFFFFF}";
	new total = Add(2, 3);
	return total == 5 ? 1 : 0;
}

#define START_XP 5
